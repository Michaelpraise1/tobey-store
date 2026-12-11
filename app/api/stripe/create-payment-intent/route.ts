import { NextResponse } from 'next/server';
import Stripe from 'stripe';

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

    const totalAmount = items.reduce(
      (acc, item) => acc + (item.product.price || 0) * item.quantity,
      0
    );

    // Stripe amounts are in cents
    const amountInCents = Math.round(totalAmount * 100);

    if (amountInCents < 50) {
      return NextResponse.json(
        { error: 'Order total is below the minimum charge amount ($0.50).' },
        { status: 400 }
      );
    }

    const stripe = getStripeClient();

    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInCents,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      metadata: {
        product_count: items.length.toString(),
        product_ids: items.map((i) => i.product._id).join(','),
      },
    });

    return NextResponse.json({ clientSecret: paymentIntent.client_secret });
  } catch (error: any) {
    console.error('[stripe/create-payment-intent] Error:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to create payment intent' },
      { status: 500 }
    );
  }
}
