import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { backendClient } from '@/sanity/lib/backendClient';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!secretKey || (!secretKey.startsWith('sk_') && !secretKey.startsWith('rk_'))) {
    return NextResponse.json({ error: 'Stripe server key is not configured.' }, { status: 500 });
  }

  if (!webhookSecret) {
    return NextResponse.json({ error: 'Stripe webhook secret is not configured.' }, { status: 500 });
  }

  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return NextResponse.json({ error: 'Missing Stripe signature.' }, { status: 400 });
  }

  const rawBody = await request.text();
  const stripe = new Stripe(secretKey, { apiVersion: '2026-04-22.dahlia' });

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    console.error('[Stripe Webhook] Signature verification failed:', error);
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 400 });
  }

  if (event.type !== 'payment_intent.succeeded') {
    return NextResponse.json({ received: true });
  }

  const paymentIntent = event.data.object as Stripe.PaymentIntent;
  const orderDocId = paymentIntent.metadata?.sanityOrderDocId;

  if (!orderDocId) {
    console.error('[Stripe Webhook] PaymentIntent missing sanityOrderDocId metadata:', paymentIntent.id);
    return NextResponse.json({ error: 'Missing order metadata.' }, { status: 400 });
  }

  if (!process.env.SANITY_API_TOKEN) {
    return NextResponse.json({ error: 'Sanity API token is not configured.' }, { status: 500 });
  }

  try {
    const existing = await backendClient.fetch<{ _id: string; stripeEventId?: string } | null>(
      '*[_type == "order" && _id == $orderDocId][0]{ _id, stripeEventId }',
      { orderDocId }
    );

    if (!existing) {
      console.error('[Stripe Webhook] Sanity order not found:', orderDocId);
      return NextResponse.json({ error: 'Order not found.' }, { status: 404 });
    }

    if (existing.stripeEventId === event.id) {
      return NextResponse.json({ received: true, duplicate: true });
    }

    await backendClient.patch(existing._id).set({
      stripePaymentIntentId: paymentIntent.id,
      stripeEventId: event.id,
      status: 'processing',
      fulfillmentStatus: 'pending_fulfillment',
      paidAt: new Date().toISOString(),
    }).commit();

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('[Stripe Webhook] Failed to mark order paid:', error);
    return NextResponse.json({ error: 'Failed to update order.' }, { status: 500 });
  }
}
