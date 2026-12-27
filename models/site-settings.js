const mongoose = require('mongoose');
const { Schema, model, models } = mongoose;

const SiteSettingsSchema = new Schema(
  {
    _id: { type: String, default: 'global' },
    siteName: { type: String, required: true, trim: true, maxlength: 80, default: 'ShopTrack' },
    contactEmail: { type: String, required: true, trim: true, lowercase: true, maxlength: 254, default: 'support@shoptrack.com' },
    smartsuppCode: { type: String, trim: true, maxlength: 10000, default: '' },
  },
  { timestamps: true, versionKey: false }
);

const SiteSettings = models.SiteSettings || model('SiteSettings', SiteSettingsSchema);

module.exports = { SiteSettings, SiteSettingsSchema };
