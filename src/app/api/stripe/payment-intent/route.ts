import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { stripe, getOrCreateStripeCustomer, getOrCreateStripeProduct } from "@/lib/stripe";
import Stripe from "stripe";

// POST /api/stripe/payment-intent
// Creates a real recurring Stripe Subscription & PaymentSheet credentials for native mobile apps (iOS / Android)
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { customerId, plan, subscriptionPackageId, promoCode } = body;

    if (!customerId) {
      return NextResponse.json({ error: "customerId is required" }, { status: 400 });
    }

    if (!plan || !["MONTHLY", "ANNUAL"].includes(plan)) {
      return NextResponse.json({ error: "plan must be MONTHLY or ANNUAL" }, { status: 400 });
    }

    const customer = await prisma.customer.findUnique({
      where: { id: parseInt(customerId) },
    });

    if (!customer) {
      return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    }

    // Resolve Price and Package info
    let price = plan === "MONTHLY" ? 9.99 : 79.99;
    let packageName = plan === "MONTHLY" ? "Monthly Subscription" : "Annual Subscription";

    if (subscriptionPackageId) {
      const pkg = await prisma.subscriptionPackage.findUnique({
        where: { id: parseInt(subscriptionPackageId) },
      });
      if (pkg) {
        price = plan === "MONTHLY" ? pkg.priceMonthly : pkg.priceYearly;
        packageName = pkg.titleEn || packageName;
      }
    }

    // Apply Promo Code if valid
    let discountAmount = 0;
    let appliedCode = "";
    if (promoCode && typeof promoCode === "string") {
      const foundCode = await prisma.promoCode.findFirst({
        where: { code: promoCode.trim(), isActive: true },
      });
      if (foundCode) {
        const now = new Date();
        const isValidDate =
          (!foundCode.validFrom || foundCode.validFrom <= now) &&
          (!foundCode.validUntil || foundCode.validUntil >= now);
        const hasUsesLeft = foundCode.maxUses == null || foundCode.usedCount < foundCode.maxUses;

        if (isValidDate && hasUsesLeft) {
          appliedCode = foundCode.code;
          if (foundCode.discountType === "PERCENTAGE") {
            discountAmount = price * (foundCode.discountValue / 100);
            if (foundCode.maxDiscountAmount != null && discountAmount > foundCode.maxDiscountAmount) {
              discountAmount = foundCode.maxDiscountAmount;
            }
          } else {
            discountAmount = Math.min(price, foundCode.discountValue);
          }
        }
      }
    }

    const finalPrice = Math.max(0.5, parseFloat((price - discountAmount).toFixed(2)));
    const unitAmountCents = Math.round(finalPrice * 100);

    // Get or create Stripe customer & reusable Stripe product
    const packageKey = subscriptionPackageId
      ? `pkg_${subscriptionPackageId}_${plan.toLowerCase()}`
      : `default_${plan.toLowerCase()}`;

    const [stripeCustomer, stripeProduct] = await Promise.all([
      getOrCreateStripeCustomer({
        customerId: customer.id,
        email: customer.email,
        name: customer.fullname,
      }),
      getOrCreateStripeProduct({
        packageKey,
        name: packageName,
      }),
    ]);

    // Create an ephemeral key for the mobile PaymentSheet
    const ephemeralKey = await stripe.ephemeralKeys.create(
      { customer: stripeCustomer.id },
      { apiVersion: "2025-02-24.acacia" }
    );

    // Create a real recurring Stripe Subscription in default_incomplete state.
    // Once the user confirms in PaymentSheet, Stripe activates the subscription,
    // saves the payment method for automatic renewals, and fires invoice.payment_succeeded.
    const subscription = await stripe.subscriptions.create({
      customer: stripeCustomer.id,
      items: [
        {
          price_data: {
            currency: "eur",
            product: stripeProduct.id,
            unit_amount: unitAmountCents,
            recurring: {
              interval: plan === "MONTHLY" ? "month" : "year",
            },
          },
        },
      ],
      payment_behavior: "default_incomplete",
      payment_settings: {
        save_default_payment_method: "on_subscription",
      },
      metadata: {
        customerId: customer.id.toString(),
        subscriptionPackageId: subscriptionPackageId ? subscriptionPackageId.toString() : "",
        plan,
        promoCode: appliedCode,
        finalPrice: finalPrice.toString(),
      },
      expand: ["latest_invoice.confirmation_secret"],
    });

    const latestInvoice = subscription.latest_invoice as (Stripe.Invoice & {
      payment_intent?: Stripe.PaymentIntent | string | null;
    }) | null;

    let clientSecret = latestInvoice?.confirmation_secret?.client_secret || null;
    let paymentIntentId: string | null = null;

    if (!clientSecret && latestInvoice?.payment_intent) {
      if (typeof latestInvoice.payment_intent === "string") {
        const pi = await stripe.paymentIntents.retrieve(latestInvoice.payment_intent);
        clientSecret = pi.client_secret;
        paymentIntentId = pi.id;
      } else {
        clientSecret = latestInvoice.payment_intent.client_secret;
        paymentIntentId = latestInvoice.payment_intent.id;
      }
    }

    if (!paymentIntentId && clientSecret && clientSecret.includes("_secret_")) {
      paymentIntentId = clientSecret.split("_secret_")[0];
    }

    if (!clientSecret) {
      throw new Error("Stripe did not return a confirmation client secret for the subscription invoice.");
    }

    return NextResponse.json({
      subscriptionId: subscription.id,
      paymentIntentId: paymentIntentId || subscription.id,
      clientSecret,
      ephemeralKey: ephemeralKey.secret,
      customer: stripeCustomer.id,
      publishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || "",
      amount: finalPrice,
      currency: "EUR",
    });
  } catch (error: unknown) {
    console.error("Error creating Stripe subscription for mobile:", error);
    const message = error instanceof Error ? error.message : "Failed to initialize mobile payment";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
