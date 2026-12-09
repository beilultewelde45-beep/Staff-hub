import mongoose from 'mongoose';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // "08:00" … "23:59"

const workScheduleSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Schedule name is required'], unique: true, trim: true },
    // 1 = Monday … 7 = Sunday
    workDays: {
      type: [{ type: Number, min: 1, max: 7, validate: { validator: Number.isInteger, message: 'Work days must be 1-7' } }],
      default: [1, 2, 3, 4, 5],
      validate: { validator: (v) => v.length > 0, message: 'A schedule needs at least one work day' },
    },
    startTime: { type: String, default: '08:00', match: [TIME_RE, 'Start time must look like 08:00'] },
    endTime: { type: String, default: '17:00', match: [TIME_RE, 'End time must look like 17:00'] },
    graceMinutes: { type: Number, default: 15, min: [0, 'Grace period cannot be negative'] },
  },
  { timestamps: true },
);

export const WorkSchedule = mongoose.models.WorkSchedule || mongoose.model('WorkSchedule', workScheduleSchema);