const mongoose = require('mongoose');
const { Schema, model, models } = mongoose;

const TIMELINE_EVENTS = [
  'Pending',
  'Label created',
  'Packed',
  'Picked up',
  'In transit',
  'Arrived at hub',
  'Out for delivery',
  'Delivered',
  'Exception',
  'Cancelled',
];

const PEER_STATUSES = ['Pending', 'Due on delivery', 'Paid', 'Waived'];

const AddressSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    company: { type: String, trim: true, maxlength: 120 },
    address1: { type: String, required: true, trim: true, maxlength: 200 },
    address2: { type: String, trim: true, maxlength: 200 },
    city: { type: String, required: true, trim: true, maxlength: 80 },
    state: { type: String, required: true, trim: true, maxlength: 80 },
    postalCode: { type: String, required: true, trim: true, maxlength: 20 },
    country: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, trim: true, maxlength: 40 },
    email: { type: String, trim: true, lowercase: true, maxlength: 254 },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: {
        type: [Number],
        default: undefined,
        validate: {
          validator: (v) => v === undefined || (Array.isArray(v) && v.length === 2),
          message: 'coordinates must be [longitude, latitude]',
        },
      },
    },
  },
  { _id: false }
);

const TimelineEventSchema = new Schema(
  {
    status: { type: String, required: true, enum: TIMELINE_EVENTS },
    description: { type: String, required: true, trim: true, maxlength: 500 },
    location: { type: String, trim: true, maxlength: 200 },
    timestamp: { type: Date, required: true },
    performedBy: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false }
);

const FeeSchema = new Schema(
  {
    currency: { type: String, required: true, trim: true, uppercase: true, maxlength: 3, default: 'USD' },
    amount: { type: Number, required: true, min: 0, default: 0 },
    status: { type: String, required: true, enum: PEER_STATUSES, default: 'Pending' },
    note: { type: String, trim: true, maxlength: 500 },
    updatedBy: { type: String, trim: true, maxlength: 120 },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const ProductSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, trim: true, maxlength: 2000 },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    weightKg: { type: Number, min: 0, default: 0 },
  },
  { _id: false }
);

const ShipmentSchema = new Schema(
  {
    trackingCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
      match: /^[A-Z0-9-]{4,40}$/,
    },
    status: {
      type: String,
      required: true,
      default: 'Pending',
      enum: TIMELINE_EVENTS,
      index: true,
    },
    carrier: { type: String, trim: true, maxlength: 120, default: 'ShopTrack Express' },
    serviceLevel: { type: String, trim: true, maxlength: 60, default: 'Standard' },
    waybill: { type: String, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 1000 },
    sender: { type: AddressSchema, required: true },
    receiver: { type: AddressSchema, required: true },
    products: { type: [ProductSchema], default: [] },
    fee: { type: FeeSchema, default: () => ({}) },
    proof: {
      photoUrl: { type: String, trim: true, maxlength: 1000 },
      videoUrl: { type: String, trim: true, maxlength: 1000 },
      note: { type: String, trim: true, maxlength: 500 },
      capturedAt: { type: Date },
    },
    currentLocation: {
      name: { type: String, trim: true, maxlength: 200 },
      coordinates: {
        type: [Number],
        default: undefined,
        validate: {
          validator: (v) => v === undefined || (Array.isArray(v) && v.length === 2),
          message: 'coordinates must be [longitude, latitude]',
        },
      },
    },
    progress: { type: Number, min: 0, max: 100 },
    estimatedDelivery: { type: Date },
    deliveredAt: { type: Date },
    timeline: { type: [TimelineEventSchema], default: [] },
    notes: { type: String, trim: true, maxlength: 2000 },
    lastEventAt: { type: Date },
  },
  {
    timestamps: true,
    versionKey: '__v',
  }
);

ShipmentSchema.index({ status: 1, estimatedDelivery: 1 });
ShipmentSchema.index({ 'receiver.email': 1 });

ShipmentSchema.pre('validate', function () {
  if (this.status === 'Delivered' && !this.deliveredAt) {
    this.deliveredAt = new Date();
  }
  if (this.timeline && this.timeline.length > 0) {
    const last = this.timeline[this.timeline.length - 1];
    this.lastEventAt = last.timestamp;
  }
});

ShipmentSchema.methods.addEvent = function (status, description, meta = {}) {
  this.timeline.push({
    status,
    description,
    location: meta.location || this.currentLocation?.name,
    timestamp: meta.timestamp || new Date(),
    performedBy: meta.performedBy,
  });
  this.status = status;
  if (meta.location) {
    this.currentLocation = {
      name: meta.location,
      ...(meta.coordinates ? { coordinates: meta.coordinates } : {}),
    };
  }
  if (status === 'Delivered') this.deliveredAt = new Date();
  else this.deliveredAt = undefined;
  if (this.currentLocation?.coordinates) {
    if (!this.sender?.location?.coordinates) {
      this.sender.location = {
        type: 'Point',
        coordinates: this.currentLocation.coordinates,
      };
    }
  }
  return this;
};

ShipmentSchema.statics.findByTrackingCode = function (code) {
  return this.findOne({ trackingCode: String(code).trim().toUpperCase() });
};

const Shipment = models.Shipment || model('Shipment', ShipmentSchema);

module.exports = { Shipment, ShipmentSchema, TIMELINE_EVENTS };