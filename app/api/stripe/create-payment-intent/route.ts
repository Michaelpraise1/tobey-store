import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { backendClient } from '@/sanity/lib/backendClient';

function getStripeClient() {
  const secretKey = process.env.STRIPE_SECRET_KEY;

  if (!secretKey || (!secretKey.startsWith('sk_') && !secretKey.startsWith('rk_'))) {
    throw new Error('Stripe secret key is not configured. Add sk_live_..., sk_test_..., rk_live_..., or rk_test_... to STRIPE_SECRET_KEY.');
  }

  return new Stripe(secretKey, {
    apiVersion: '2026-04-22.dahlia',
  });
}

interface CartItemPayload {
  product: {
    _id: string;
    title?: string;
    price?: number;
  };
  quantity: number;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { items } = body as { items: CartItemPayload[] };

    if (!items || items.length === 0) {
      return NextResponse.json({ error: 'Cart is empty' }, { status: 400 });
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

    if (items.some((item) => !Number.isInteger(item.quantity) || item.quantity < 1)) {
      return NextResponse.json({ error: 'Invalid cart quantity.' }, { status: 400 });
    }

    const totalAmount = items.reduce((acc, item) => {
      return acc + (productPrices.get(item.product._id) || 0) * item.quantity;
    }, 0);

    // Stripe amounts are in cents
    const amountInCents = Math.round(totalAmount * 100);

    if (amountInCents < 50) {
      return NextResponse.json(
        { error: 'Order total is below the minimum charge amount ($0.50).' },
        { status: 400 }
      );
    }

    const orderNumber = `ORD-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

    // Create a pending Sanity order
    const sanityOrder = await backendClient.create({
      _type: 'order',
      orderNumber,
      customerName: 'Pending Checkout',
      customerEmail: 'pending@checkout.local',
      clerkUserId: 'guest',
      amount: totalAmount,
      currency: 'USD',
      status: 'pending',
      fulfillmentStatus: 'pending_fulfillment',
      products: items.map((item) => ({
        product: {
          _type: 'reference',
          _ref: item.product._id,
        },
        quantity: item.quantity,
        price: productPrices.get(item.product._id) || 0,
      })),
    });

    const stripe = getStripeClient();

    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInCents,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      metadata: {
        product_count: items.length.toString(),
        product_ids: items.map((i) => i.product._id).join(','),
        sanityOrderDocId: sanityOrder._id, // Attach Sanity order ID to Stripe metadata
      },
    });

    return NextResponse.json({
      clientSecret: paymentIntent.client_secret,
      sanityOrderDocId: sanityOrder._id,
    });
  } catch (error: unknown) {
    console.error('[stripe/create-payment-intent] Error:', error);
    return NextResponse.json(
      { error: (error as Error).message || 'Failed to create payment intent' },
      { status: 500 }
    );
  }
}
