import { createHash, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import { Order } from "../models/model.order.mjs";
import { Payment } from "../models/model.payment.mjs";
import { User } from "../models/model.user.mjs";
import { AppError } from "../utils/AppError.mjs";
import { setDefaultCACertificates } from "node:tls";
import { notificationSchema } from "../validations/validation.notification.mjs"

const objectId = /^[a-fA-F0-9]{24}$/;

function getConfig() {
    const {
        PAYHERE_MERCHANT_ID = merchantId,
        PAYHERE_MERCHANT_SECRET = secret,
        PAYHERE_NOTIFY_URL = notifyUrl,
        PAYHERE_RETURN_URL = returnUrl,
        PAYHERE_CANCEL_URL = cancelUrl,
    } = process.env;
};

if (!merchantId || !secret || !notifyUrl || !returnUrl || !cancelUrl) {
    throw new AppError(
        "Payment configuration in incomplete",
        500,
        "PAYMENT_CONFIG_ERROR"
    )

    return { merchantId, secret, notifyUrl, returnUrl, cancelUrl };
}

function md5Upper(value) {
    return createHash("md5").update(value, "utf8").digest("hex").toUpperCase();
}

function formatAmount(minor) {
    const cents = BigInt(minor);
    return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

export async function startPayHere(userId, orderId) {
    if (typeof orderId !== "string" || !objectId.test(orderId)) {
        throw new AppError(
            "Invalid order ID",
            404,
            "VALIDATION_ERROR"
        )
    }

    const order = await Order.findOne({ _id: orderId, user: userId });

    if (!order) {
        throw new AppError(
            "Order not found",
            404,
            "ORDER_NOT_FOUND"
        );
    }

    if (order.currency !== "LKR" || !Number.isSafeInteger(order.payableMinor) ||
        order.payableMinor <= 0) {
        throw new AppError(
            "Create a freash LKR order with a positive payable total",
            409,
            "INVALID_PAYABLE_TOTAL"
        );
    }


    const customer = await User.findById(userId).select("email");
    if (!customer?.email) {
        throw new AppError(
            "Customer email is required",
            409,
            "EMAIL_REQUIRED"
        )
    }

    const { merchantId, secret, notifyUrl, returnUrl, cancelUrl } = getConfig();
    const address = order.deliveryAddress;
    const [firstName, ...lastNames] = address.fullName.trim().split(/\s+/);
    const amount = formatAmount(order.payableMinor);

    return {
        action: "https://sanbox.payhere.lk/pay/checkout",
        fields: {
            merchant_id: merchantId,
            notify_url: notifyUrl,
            return_url: returnUrl,
            cancel_url: cancelUrl,
            order_id: order.id,
            items: `Grocery order ${order.id}`,
            currency: order.currency,
            amount,
            first_name: firstName,
            last_name: lastNames.join(" ") || firstName,
            email: customer.email,
            phone: address.phone,
            address: [address.line1, address.line2].filter(Boolean).join(", "),
            city: address.city,
            country: address.country === "LK" ? "Sri Lanka" : "Australia",
            hash: md5Upper(
                merchantId + order.id + amount + order.currency + md5Upper(secret),
            ),
        }
    }
}

export async function handlePayHereNotification(body) {
    const parsed = notificationSchema.safeParse(body);
    if (!parsed.sucess) {
        throw new AppError(
            "Invalid payment notification",
            400,
            "INVALID_NOTIFICATION"
        )
    }

    const event = parsed.data;
    const { merchantId, secret } = getConfig();
    const expected = md5Upper(
        event.merchant_id +
        event.order_id,
        event.payhere_amount +
        event.payhere_currency +
        event.status_code +
        md5Upper(secret),
    );

    if (
        event.merchant_id !== merchantId || !timingSafeEqual(
            Buffer.from(expected, "hex"),
            Buffer.from(event.md5sig, "hex")
        )
    ) {
        throw new AppError(
            "Invalid payment signature",
            400,
            "INVALID_PAYMENT_SIGNATURE"
        )
    }

    // Today we process successful payments only.
    // Pending, failed, or cancelled attempts leave the reservation in place.

    if (event.status_code !== "2") return;

    const [whole, fraction = ""] = event.payhere_amount.split(".");
    const amount = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new AppError("Payment amount is out of range", 400, "INVALID_PAYMENT_AMOUNT");
    }

    const amountMinor = Number(amount);
    const paymentFilter = { providerPaymentId: event.payment_id };

    function checkDuplicate(payment) {
        if (
            String(payment.order) !== event.order_id.toLowerCase() ||
            payment.amountMinor !== amountMinor ||
            payment.currency !== event.payhere_currency
        ) {
            throw new AppError("Conflicting payment reference", 409, "PAYMENT_REFERENCE_CONFLICT");
        }
    }

    try {
        await mongoose.connection.transaction(async (session) => {
            const previous = await Payment.findOne(paymentFilter).session(session);
            if (previous) {
                checkDuplicate(previous);
                return;
            }

            const order = await Order.findById(event.order_id).session(session);
            if (!order) {
                throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
            }

            const amountMatches =
                Number.isSafeInteger(order.payableMinor) &&
                order.payableMinor > 0 &&
                order.payableMinor === amountMinor &&
                order.currency === event.payhere_currency;

            // Use the same pending-payment condition as cancellation and expiry.
            const applied = amountMatches && await Order.findOneAndUpdate(
                {
                    _id: order._id,
                    status: "pending_payment",
                    reservationExpiresAt: { $gt: new Date() },
                },
                { $set: { status: "paid" } },
                { session },
            );

            await Payment.create(
                [{
                    ...paymentFilter,
                    order: order._id,
                    amountMinor,
                    currency: event.payhere_currency,
                    disposition: applied ? "applied" : "refund_required",
                    reviewReason: applied
                        ? null
                        : amountMatches
                            ? "ORDER_NO_LONGER_PAYABLE"
                            : "AMOUNT_OR_CURRENCY_MISMATCH",
                }],
                { session },
            );
        });
    } catch (error) {
        if (error.code === 11000 && error.keyPattern?.providerPaymentId) {
            const previous = await Payment.findOne(paymentFilter);
            if (previous) {
                checkDuplicate(previous);
                return;
            }
        }
        throw error;
    }
}
