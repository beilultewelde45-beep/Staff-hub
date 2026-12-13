import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

const performanceReviewSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  reviewer: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  period: { type: String, required: true, trim: true, maxlength: 40 },
  rating: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
  comments: { type: String, required: true, trim: true, maxlength: 2000 },
}, { timestamps: true });

performanceReviewSchema.index({ employee: 1, period: 1 }, { unique: true });
performanceReviewSchema.index({ reviewer: 1, createdAt: -1 });
protectFromDeletion(performanceReviewSchema, 'Performance review');

export const PerformanceReview = mongoose.models.PerformanceReview || mongoose.model('PerformanceReview', performanceReviewSchema);
