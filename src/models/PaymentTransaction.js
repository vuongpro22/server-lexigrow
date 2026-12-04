import mongoose from 'mongoose'

const paymentTransactionSchema = new mongoose.Schema(
  {
    orderCode: {
      type: Number,
      required: true,
      unique: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    // Who paid for this subscription. For self-purchase it equals `user`;
    // when a parent buys for a child, `user` is the child and this is the parent.
    purchasedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPlan',
      required: true,
    },
    planSlug: {
      type: String,
      required: true,
    },
    planName: {
      type: String,
      required: true,
    },
    tier: {
      type: String,
      enum: ['plus', 'pro', 'ultra'],
      required: true,
    },
    targetRole: {
      type: String,
      enum: ['student', 'teacher'],
      required: true,
    },
    billingCycle: {
      type: String,
      enum: ['monthly', 'yearly'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    // PayOS settles in VND. Kept explicit so reconciliation can reject a
    // provider response in another currency instead of comparing bare numbers.
    currency: {
      type: String,
      default: 'VND',
    },
    status: {
      type: String,
      enum: ['PENDING', 'ACTIVATING', 'PAID', 'CANCELLED', 'EXPIRED'],
      default: 'PENDING',
    },
    payosPaymentLinkId: {
      type: String,
      default: '',
    },
    checkoutUrl: {
      type: String,
      default: '',
    },
    qrCode: {
      type: String,
      default: '',
    },
    paidAt: {
      type: Date,
      default: null,
    },
    webhookData: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    webhookReceivedAt: {
      type: Date,
      default: null,
    },
    // Which path first activated the paid order. Late webhook deliveries keep
    // their payload in webhookData without re-activating the subscription.
    activationSource: {
      type: String,
      enum: ['WEBHOOK', 'RECONCILE'],
      default: null,
    },
    reconcileData: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    reconciledAt: {
      type: Date,
      default: null,
    },
    reconcileAttempts: {
      type: Number,
      default: 0,
    },
    nextReconcileAt: {
      type: Date,
      default: null,
    },
    reconcilingUntil: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
)

paymentTransactionSchema.index({ user: 1, createdAt: -1 })
paymentTransactionSchema.index({ purchasedBy: 1, createdAt: -1 })
paymentTransactionSchema.index({ status: 1, createdAt: 1 })
paymentTransactionSchema.index({ status: 1, nextReconcileAt: 1, reconcilingUntil: 1 })

const PaymentTransaction = mongoose.model('PaymentTransaction', paymentTransactionSchema)
export default PaymentTransaction
