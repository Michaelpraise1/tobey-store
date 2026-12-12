/**
 * POST /api/create-order
 *
 * Handles regular shop product checkout.
 * Flow:
 *  1. Validate request body
 *  2. Save order to Sanity with status "pending"
 *  3. Look up printifyProductId + printifyVariantId for each cart item
 *  4. Submit order to Printify for print + fulfillment
 *  5. Update the Sanity order doc with Printify's order ID
 *  6. Send confirmation email via Resend
 *
 * Printify is NEVER mentioned in any customer-facing response.
 */

import { NextResponse } from 'next/server';
import { Resend } from 'resend';
import { ReceiptEmail } from '@/components/emails/ReceiptEmail';
import { backendClient } from '@/sanity/lib/backendClient';
import {
  createPrintifyOrder,
  buildPrintifyLineItem,
  type PrintifyAddress,
  type PrintifyLineItem,
} from '@/lib/printify';
import Stripe from 'stripe';

const resend = new Resend(process.env.RESEND_API_KEY);

// ─── Types ────────────────────────────────────────────────────────────────────

interface CartItemPayload {
  product: {
    _id: string;
    title?: string;
    price?: number;
    printifyProductId?: string;
    printifyVariantMap?: Array<{
      size?: string;
      color?: string;
      printifyVariantId?: number;
    }>;
  };
  quantity: number;
  selectedSize?: string;
  selectedColor?: string;
}

interface CustomerPayload {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  country: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateOrderId(): string {
  return `ORD-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
}

/**
 * Resolve the Printify variant ID for a cart item.
 * Matches on size + color from the product's printifyVariantMap stored in Sanity.
 * Returns undefined if the product has no Printify configuration.
 */
function resolvePrintifyVariantId(item: CartItemPayload): number | undefined {
  const variantMap = item.product.printifyVariantMap;
  if (!variantMap || variantMap.length === 0) return undefined;

  // Exact size + color match
  const exact = variantMap.find(
    (v) =>
      (!item.selectedSize || v.size === item.selectedSize) &&
      (!item.selectedColor || v.color === item.selectedColor)
  );
  if (exact?.printifyVariantId) return exact.printifyVariantId;

  // Fallback: match size only
  if (item.selectedSize) {
    const sizeOnly = variantMap.find((v) => v.size === item.selectedSize);
    if (sizeOnly?.printifyVariantId) return sizeOnly.printifyVariantId;
  }

  // Last resort: first entry
  return variantMap[0]?.printifyVariantId;
}

// ─── Route Handler ────────────────────────────────────────────────────────────

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { items, customer, userId, paymentMethod, paypalOrderId, stripePaymentIntentId, sanityOrderDocId: pendingSanityOrderDocId } = body as {
      items: CartItemPayload[];
      customer: CustomerPayload;
      paymentMethod?: string;
      paypalOrderId?: string;
      stripePaymentIntentId?: string;
      userId?: string;
      sanityOrderDocId?: string;
    };

    // ── 1. Validate ────────────────────────────────────────────────────────────
    if (!items || !customer || items.length === 0) {
      return NextResponse.json(
        { error: 'Missing required order details.' },
        { status: 400 }
      );
    }

    if (!customer.email || !customer.firstName || !customer.address || !customer.city) {
      return NextResponse.json(
        { error: 'Incomplete customer information.' },
        { status: 400 }
      );
    }

    let serverTotalAmount = 0;

    if (paymentMethod === 'card') {
      if (!stripePaymentIntentId) {
        return NextResponse.json({ error: 'Stripe PaymentIntent is required.' }, { status: 400 });
      }

      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (!secretKey || (!secretKey.startsWith('sk_') && !secretKey.startsWith('rk_'))) {
        return NextResponse.json({ error: 'Stripe server key is not configured.' }, { status: 500 });
      }

      const stripe = new Stripe(secretKey, { apiVersion: '2026-04-22.dahlia' });
      const paymentIntent = await stripe.paymentIntents.retrieve(stripePaymentIntentId);
      if (paymentIntent.status !== 'succeeded') {
        return NextResponse.json({ error: 'Payment has not succeeded.' }, { status: 400 });
      }

      const ids = [...new Set(items.map((item) => item.product._id))];
      const products = await backendClient.fetch<Array<{ _id: string; price?: number }>>(
        '*[_id in $ids]{ _id, price }',
        { ids }
      );
      const productPrices = new Map(products.map((product) => [product._id, product.price || 0]));

      if (products.length !== ids.length) {
        return NextResponse.json({ error: 'One or more cart products are unavailable.' }, { status: 400 });
      }

      const serverTotalInCents = Math.round(items.reduce((sum, item) => {
        if (!Number.isInteger(item.quantity) || item.quantity < 1) return sum;
        return sum + (productPrices.get(item.product._id) || 0) * item.quantity * 100;
      }, 0));

      if (paymentIntent.amount !== serverTotalInCents) {
        return NextResponse.json({ error: 'Payment amount does not match the cart total.' }, { status: 400 });
      }

      serverTotalAmount = serverTotalInCents / 100;
    }

    let orderId = generateOrderId();
    const totalAmount = paymentMethod === 'card'
      ? serverTotalAmount
      : items.reduce((sum, item) => sum + (item.product.price || 0) * item.quantity, 0);

    // ── 2. Save order to Sanity (status: pending) ──────────────────────────────
    let sanityOrderDocId: string | null = pendingSanityOrderDocId || null;

    if (!process.env.SANITY_API_TOKEN) {
      console.warn('[Sanity] SANITY_API_TOKEN is not set — order will not be persisted.');
    } else {
      try {
        const ids = [...new Set(items.map((item) => item.product._id))];
        const products = await backendClient.fetch<Array<{ _id: string; price?: number }>>(
          '*[_id in $ids]{ _id, price }',
          { ids }
        );
        const productPrices = new Map(products.map((product) => [product._id, product.price || 0]));

        const productsPayload = items.map((item, index) => ({
          _key: `item_${index}`,
          product: { _type: 'reference', _ref: item.product._id },
          quantity: item.quantity,
          price: productPrices.get(item.product._id) || 0,
        }));

        if (pendingSanityOrderDocId) {
          const existing = await backendClient.fetch<{ _id: string; orderNumber?: string } | null>(
            '*[_id == $id][0]{ _id, orderNumber }',
            { id: pendingSanityOrderDocId }
          );

          if (existing) {
            sanityOrderDocId = existing._id;
            if (existing.orderNumber) {
              orderId = existing.orderNumber;
            }

            await backendClient.patch(existing._id).set({
              customerName: `${customer.firstName} ${customer.lastName}`,
              customerEmail: customer.email,
              clerkUserId: userId || 'guest',
              paymentMethod: paymentMethod || 'card',
              paypalOrderId: paypalOrderId || undefined,
              stripePaymentIntentId: stripePaymentIntentId || undefined,
              amount: totalAmount,
              currency: 'USD',
              status: 'processing',
              fulfillmentStatus: 'pending_fulfillment',
              address: {
                name: `${customer.firstName} ${customer.lastName}`,
                address: `${customer.address}${customer.city ? `, ${customer.city}` : ''}`,
                state: customer.state,
                zip: customer.zipCode,
              },
              products: productsPayload,
            }).commit();

            console.log(`[Sanity] Pending order ${existing._id} updated successfully.`);
          }
        }

        if (!sanityOrderDocId) {
          const doc = await backendClient.create({
            _type: 'order',
            orderNumber: orderId,
            customerName: `${customer.firstName} ${customer.lastName}`,
            customerEmail: customer.email,
            clerkUserId: userId || 'guest',
            paymentMethod: paymentMethod || 'card',
            paypalOrderId: paypalOrderId || undefined,
            stripePaymentIntentId: stripePaymentIntentId || undefined,
            amount: totalAmount,
            currency: 'USD',
            status: 'processing',
            fulfillmentStatus: 'pending_fulfillment',
            address: {
              name: `${customer.firstName} ${customer.lastName}`,
              address: `${customer.address}${customer.city ? `, ${customer.city}` : ''}`,
              state: customer.state,
              zip: customer.zipCode,
            },
            products: productsPayload,
          });
          sanityOrderDocId = doc._id;
          console.log(`[Sanity] Order ${orderId} saved (doc: ${doc._id})`);
        }
      } catch (sanityErr) {
        console.error('[Sanity] Failed to save or update order:', sanityErr);
      }
    }

    // ── 3. Build Printify line items ───────────────────────────────────────────
    const shopId = process.env.PRINTIFY_SHOP_ID;
    const printifyApiKey = process.env.PRINTIFY_API_KEY;

    let printifyOrderId: string | null = null;

    if (!shopId || !printifyApiKey) {
      console.warn('[Printify] API credentials not configured — skipping fulfillment submission.');
    } else {
      const printifyLineItems: PrintifyLineItem[] = [];
      const skippedItems: string[] = [];

      for (const item of items) {
        if (!item.product.printifyProductId) {
          skippedItems.push(item.product.title || item.product._id);
          continue;
        }

        const variantId = resolvePrintifyVariantId(item);
        if (!variantId) {
          skippedItems.push(item.product.title || item.product._id);
          console.warn(
            `[Printify] No variant ID found for product "${item.product.title}" (size: ${item.selectedSize}, color: ${item.selectedColor})`
          );
          continue;
        }

        printifyLineItems.push(
          buildPrintifyLineItem({
            printifyProductId: item.product.printifyProductId,
            printifyVariantId: variantId,
            quantity: item.quantity,
          })
        );
      }

      if (skippedItems.length > 0) {
        console.warn(
          `[Printify] The following items were skipped (no Printify config): ${skippedItems.join(', ')}`
        );
      }

      // ── 4. Submit to Printify ────────────────────────────────────────────────
      if (printifyLineItems.length > 0) {
        try {
          const shippingAddress: PrintifyAddress = {
            first_name: customer.firstName,
            last_name: customer.lastName,
            email: customer.email,
            phone: customer.phone || '',
            address1: customer.address,
            city: customer.city,
            state: customer.state,
            zip: customer.zipCode,
            country: customer.country || 'US',
          };

          const printifyResponse = await createPrintifyOrder(shopId, {
            external_id: orderId,
            label: `Tobey Store — ${orderId}`,
            line_items: printifyLineItems,
            shipping_method: 1, // Standard shipping
            send_shipping_notification: false, // We handle notifications ourselves
            address_to: shippingAddress,
          });

          printifyOrderId = printifyResponse.id;
          console.log(
            `[Printify] Order submitted successfully. Printify ID: ${printifyOrderId}`
          );

          // ── 5. Update Sanity with Printify order ID ──────────────────────────
          if (sanityOrderDocId && process.env.SANITY_API_TOKEN) {
            try {
              await backendClient.patch(sanityOrderDocId).set({
                printifyOrderId,
                fulfillmentStatus: 'sent_to_printify',
              }).commit();
              console.log(`[Sanity] Order ${orderId} updated with Printify ID.`);
            } catch (patchErr) {
              console.error('[Sanity] Failed to patch Printify order ID:', patchErr);
            }
          }
        } catch (printifyErr: unknown) {
          // ── Fulfillment failure — hold order in pending state ──────────────
          const errMsg = printifyErr instanceof Error ? printifyErr.message : String(printifyErr);
          console.error('[Printify] Order submission failed:', errMsg);

          if (sanityOrderDocId && process.env.SANITY_API_TOKEN) {
            try {
              await backendClient.patch(sanityOrderDocId).set({
                fulfillmentStatus: 'failed',
                status: 'pending',
              }).commit();
            } catch { /* best-effort */ }
          }

          // Send admin alert
          if (process.env.RESEND_API_KEY) {
            try {
              await resend.emails.send({
                from: 'Tobey Store Alerts <onboarding@resend.dev>',
                to: 'hello@tobeystudios.com',
                subject: `⚠️ Printify fulfillment FAILED for order ${orderId}`,
                html: `<p>Order <strong>${orderId}</strong> was placed but could not be submitted to Printify.</p>
                       <p><strong>Error:</strong> ${errMsg}</p>
                       <p>Please review and manually re-submit from the Sanity dashboard.</p>`,
              });
            } catch { /* email failure is non-critical */ }
          }

          // Don't expose Printify in error — customer still gets their order ID
          // The order is held in "pending_fulfillment" for manual retry
        }
      }
    }

    // ── 6. Send customer confirmation email ────────────────────────────────────
    const emailLineItems = items.map((item) => ({
      sku: item.product._id,
      name: item.product.title || 'Product',
      quantity: item.quantity,
      price: item.product.price || 0,
    }));

    if (process.env.RESEND_API_KEY) {
      try {
        let confirmationAlreadySent = false;
        if (sanityOrderDocId) {
          const existingOrder = await backendClient.fetch<{ confirmationEmailSentAt?: string } | null>(
            '*[_id == $id][0]{ confirmationEmailSentAt }',
            { id: sanityOrderDocId }
          );
          confirmationAlreadySent = Boolean(existingOrder?.confirmationEmailSentAt);
        }

        if (confirmationAlreadySent) {
          console.log(`[Email] Confirmation already sent for order ${orderId}; skipping duplicate.`);
        } else {
          await resend.emails.send({
            from: 'Original Tobey Studio <onboarding@resend.dev>',
            to: customer.email,
            subject: `Your Order Confirmation #${orderId}`,
            react: ReceiptEmail({
              orderId,
              customerName: customer.firstName,
              totalAmount,
              items: emailLineItems,
            }),
          });
          console.log(`[Email] Confirmation sent to ${customer.email}`);

          // Update Sanity to record confirmation email sent
          if (sanityOrderDocId) {
            try {
              await backendClient.patch(sanityOrderDocId).set({
                confirmationEmailSentAt: new Date().toISOString(),
              }).commit();
              console.log(`[Sanity] Order ${orderId} marked as email confirmed.`);
            } catch (patchErr) {
              console.error('[Sanity] Failed to patch confirmation email status:', patchErr);
            }
          }
        }
      } catch (emailErr) {
        console.error('[Email] Failed to send confirmation:', emailErr);
        // Non-critical — order is still created
      }
    }

    // ── 7. Return success (Printify details never exposed to client) ───────────
    return NextResponse.json({
      success: true,
      orderId,
      message: 'Order placed successfully. You will receive a confirmation email shortly.',
    });

  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : 'Internal Server Error';
    console.error('[create-order] Unhandled error:', error);
    return NextResponse.json({ error: errMsg }, { status: 500 });
  }
}
