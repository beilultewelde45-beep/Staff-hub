import mongoose from 'mongoose';

// One document per counter, e.g. { _id: 'employee', seq: 7 }.
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false },
);

export const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

/**
 * Atomically add 1 to a named counter and return the new value.
 * `$inc` happens inside MongoDB in one step, so two people created at the same
 * moment can never receive the same number. Pass `session` to join a transaction.
 */
export async function nextSequence(name, session) {
  const doc = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, session },
  );
  return doc.seq;
}