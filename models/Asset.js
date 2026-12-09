import mongoose from 'mongoose';
import { nextSequence } from './Counter.js';

export const ASSET_STATUSES = ['available', 'assigned', 'damaged', 'lost', 'retired'];
export const ASSET_CATEGORIES = ['Laptop', 'Phone', 'Monitor', 'Vehicle', 'Furniture', 'Other'];

const assetSchema = new mongoose.Schema(
  {
    tag: { type: String, unique: true, required: true, trim: true }, // AST-0001, set automatically
    name: { type: String, required: [true, 'Asset name is required'], trim: true, maxlength: 120 },
    category: { type: String, enum: ASSET_CATEGORIES, default: 'Other' },
    serialNo: { type: String, trim: true, default: '' },
    purchaseDate: { type: Date, default: null },
    value: { type: Number, default: 0, min: [0, 'Value cannot be negative'], validate: { validator: Number.isInteger, message: 'Value must be whole UGX' } },
    status: { type: String, enum: ASSET_STATUSES, default: 'available' },
    currentAssignment: { type: mongoose.Schema.Types.ObjectId, ref: 'AssetAssignment', default: null },
  },
  { timestamps: true },
);

assetSchema.index({ status: 1 });

assetSchema.pre('validate', async function assignTag() {
  if (this.isNew && !this.tag) {
    const seq = await nextSequence('asset', this.$session());
    this.tag = `AST-${String(seq).padStart(4, '0')}`;
  }
});

export const Asset = mongoose.models.Asset || mongoose.model('Asset', assetSchema);
