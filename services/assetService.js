// Assets (E7): register, assign, return, acknowledge.
// BR-S1 one holder at a time · BR-S2 issue and return recorded · BR-S3 only the holder acknowledges · audited.
import mongoose from 'mongoose';
import { Asset, ASSET_CATEGORIES, ASSET_STATUSES } from '../models/Asset.js';
import { AssetAssignment, RETURN_CONDITIONS } from '../models/AssetAssignment.js';
import { Employee } from '../models/Employee.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { isDateKey, startOfDayKampala, todayKey } from '../utils/time.js';
import { log } from './auditService.js';

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const ASSET_STATUS_BADGES = Object.freeze({ available: 'b-ok', assigned: 'b-info', damaged: 'b-warn', lost: 'b-bad', retired: '' });

function requireAssetOfficer(viewer) {
  if (!hasAnyRole(viewer, ['asset'])) throw new ForbiddenError();
}
function requireReader(viewer) {
  if (!hasAnyRole(viewer, ['asset', 'hr'])) throw new ForbiddenError();
}
async function findAsset(id, session) {
  if (!OBJECT_ID_RE.test(String(id))) throw new NotFoundError('Asset not found.');
  const asset = await Asset.findById(id).session(session ?? null);
  if (!asset) throw new NotFoundError('Asset not found.');
  return asset;
}

/** Register with optional status filter and search (tag, name, serial). */
export async function list(viewer, { status = '', q = '' } = {}) {
  requireReader(viewer);
  const filter = {};
  if (ASSET_STATUSES.includes(status)) filter.status = status;
  const term = str(q).slice(0, 60);
  if (term) {
    const re = new RegExp(escapeRegex(term), 'i');
    filter.$or = [{ tag: re }, { name: re }, { serialNo: re }];
  }
  const [assets, grouped] = await Promise.all([
    Asset.find(filter)
      .sort({ tag: 1 })
      .populate({ path: 'currentAssignment', select: 'employee issuedAt acknowledgedAt', populate: { path: 'employee', select: 'firstName lastName employeeNo' } })
      .lean(),
    Asset.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(ASSET_STATUSES.map((s) => [s, 0]));
  for (const g of grouped) counts[g._id] = g.n;
  counts.all = Object.values(counts).reduce((a, b) => a + b, 0);
  return { assets, counts };
}

export function cleanAsset(input = {}) {
  const errors = {};
  const name = str(input.name);
  const category = str(input.category) || 'Other';
  const serialNo = str(input.serialNo);
  const purchase = str(input.purchaseDate);
  const rawValue = str(input.value).replace(/[,\s]/g, '');
  if (!name) errors.name = 'Name is required.';
  else if (name.length > 120) errors.name = 'Name is too long (max 120 characters).';
  if (!ASSET_CATEGORIES.includes(category)) errors.category = 'Choose a category.';
  if (serialNo.length > 60) errors.serialNo = 'Serial number is too long.';
  if (purchase && (!isDateKey(purchase) || purchase > todayKey())) errors.purchaseDate = 'Purchase date must be a real date, not in the future.';
  let value = 0;
  if (rawValue) {
    value = Number(rawValue);
    if (!Number.isInteger(value) || value < 0) errors.value = 'Value must be a whole number of UGX.';
  }
  return { values: { name, category, serialNo, purchaseDate: purchase ? startOfDayKampala(purchase) : null, value }, errors };
}

export async function create(viewer, input) {
  requireAssetOfficer(viewer);
  const { values, errors } = cleanAsset(input);
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);
  return mongoose.connection.transaction(async (session) => {
    const [asset] = await Asset.create([values], { session });
    await log({ actor: viewer, action: 'asset.create', entity: 'Asset', entityId: asset._id, after: { tag: asset.tag, name: asset.name, category: asset.category }, session });
    return asset.toObject();
  });
}

/** Asset with its full assignment history (newest first) and the people it can be assigned to. */
export async function detail(viewer, id) {
  requireReader(viewer);
  const asset = (await findAsset(id)).toObject();
  const [history, people] = await Promise.all([
    AssetAssignment.find({ asset: asset._id })
      .sort({ issuedAt: -1 })
      .populate('employee', 'firstName lastName employeeNo')
      .populate('issuedBy', 'displayName')
      .populate('receivedBy', 'displayName')
      .lean(),
    Employee.find({ status: { $in: ['onboarding', 'active'] } }).select('firstName lastName employeeNo').sort({ firstName: 1 }).lean(),
  ]);
  return { asset, history, people, current: history.find((h) => h.open) ?? null };
}

/** BR-S1: assign only if available right now (atomic), and never two open assignments (unique index). */
export async function assign(viewer, assetId, { employee: employeeId, notes = '' } = {}) {
  requireAssetOfficer(viewer);
  await findAsset(assetId);
  if (!OBJECT_ID_RE.test(String(employeeId))) throw new ValidationError('Choose who receives the asset.', { employee: 'Choose an employee.' });
  const employee = await Employee.findById(employeeId).select('firstName lastName status').lean();
  if (!employee || !['onboarding', 'active'].includes(employee.status)) throw new ValidationError('Choose a current employee.', { employee: 'Choose a current employee.' });

  try {
    return await mongoose.connection.transaction(async (session) => {
      const claimed = await Asset.findOneAndUpdate({ _id: assetId, status: 'available' }, { $set: { status: 'assigned' } }, { new: true, session });
      if (!claimed) {
        const now = await Asset.findById(assetId).session(session).lean();
        throw new ValidationError(`${now.tag} is not available (it is ${now.status}). Return it first.`);
      }
      const [assignment] = await AssetAssignment.create(
        [{ asset: claimed._id, employee: employee._id, issuedBy: viewer._id, issuedAt: new Date(), issueNotes: str(notes).slice(0, 300), open: true }],
        { session },
      );
      claimed.currentAssignment = assignment._id;
      await claimed.save({ session });
      await log({
        actor: viewer,
        action: 'asset.assign',
        entity: 'Asset',
        entityId: claimed._id,
        before: { status: 'available' },
        after: { status: 'assigned', employee: employee._id, assignment: assignment._id },
        session,
      });
      return { asset: claimed.toObject(), assignment: assignment.toObject(), employeeName: `${employee.firstName} ${employee.lastName}` };
    });
  } catch (err) {
    if (err?.code === 11000) throw new ValidationError('This asset was just assigned to someone else.');
    throw err;
  }
}

/** BR-S2: close the open assignment; the condition decides the asset's new status. */
export async function returnAsset(viewer, assetId, { condition, notes = '' } = {}) {
  requireAssetOfficer(viewer);
  if (!RETURN_CONDITIONS.includes(condition)) throw new ValidationError('Choose the condition it came back in.', { condition: 'Choose a condition.' });
  const cleanNotes = str(notes).slice(0, 300);
  if (condition !== 'good' && !cleanNotes) throw new ValidationError('Describe what happened when an asset is damaged or lost.', { notes: 'Required for damaged or lost.' }); // BR-G3

  return mongoose.connection.transaction(async (session) => {
    const asset = await findAsset(assetId, session);
    const assignment = await AssetAssignment.findOneAndUpdate(
      { asset: asset._id, open: true },
      { $set: { open: false, returnedAt: new Date(), receivedBy: viewer._id, returnCondition: condition, returnNotes: cleanNotes } },
      { new: true, session },
    );
    if (!assignment) throw new ValidationError(`${asset.tag} is not assigned to anyone.`);
    const newStatus = condition === 'good' ? 'available' : condition;
    const before = asset.status;
    asset.status = newStatus;
    asset.currentAssignment = null;
    await asset.save({ session });
    await log({
      actor: viewer,
      action: 'asset.return',
      entity: 'Asset',
      entityId: asset._id,
      before: { status: before, employee: assignment.employee },
      after: { status: newStatus, condition },
      reason: cleanNotes,
      session,
    });
    return { asset: asset.toObject(), assignment: assignment.toObject() };
  });
}

/** Repaired (damaged → available) or written off (→ retired). Not for assigned assets. */
export async function setStatus(viewer, assetId, { status, reason = '' } = {}) {
  requireAssetOfficer(viewer);
  if (!['available', 'retired'].includes(status)) throw new ValidationError('Choose available or retired.');
  const cleanReason = str(reason);
  if (!cleanReason) throw new ValidationError('A reason is required to change the status.'); // BR-G3
  const asset = await findAsset(assetId);
  if (asset.status === 'assigned') throw new ValidationError('Return the asset before changing its status.');
  if (asset.status === status) throw new ValidationError(`It is already ${status}.`);
  const before = asset.status;
  await mongoose.connection.transaction(async (session) => {
    asset.status = status;
    await asset.save({ session });
    await log({ actor: viewer, action: 'asset.status', entity: 'Asset', entityId: asset._id, before: { status: before }, after: { status }, reason: cleanReason, session });
  });
  return asset.toObject();
}

/** What the signed-in employee holds now, and what they held before. */
export async function mine(viewer) {
  if (!viewer?.employee) throw new ForbiddenError('Your account is not linked to an employee record.');
  const rows = await AssetAssignment.find({ employee: viewer.employee })
    .sort({ issuedAt: -1 })
    .populate('asset', 'tag name category serialNo')
    .populate('issuedBy', 'displayName')
    .lean();
  return { current: rows.filter((r) => r.open), past: rows.filter((r) => !r.open) };
}

/** BR-S3: only the person holding the asset confirms they received it. */
export async function acknowledge(viewer, assignmentId) {
  if (!OBJECT_ID_RE.test(String(assignmentId))) throw new NotFoundError('Assignment not found.');
  const a = await AssetAssignment.findById(assignmentId).lean();
  if (!a) throw new NotFoundError('Assignment not found.');
  if (!viewer?.employee || String(a.employee) !== String(viewer.employee)) throw new ForbiddenError('Only the person who received the asset can acknowledge it.');
  if (!a.open) throw new ValidationError('This asset has already been returned.');
  if (a.acknowledgedAt) throw new ValidationError('You already acknowledged this asset.');
  await mongoose.connection.transaction(async (session) => {
    await AssetAssignment.updateOne({ _id: a._id, acknowledgedAt: null }, { $set: { acknowledgedAt: new Date() } }, { session });
    await log({ actor: viewer, action: 'asset.acknowledge', entity: 'AssetAssignment', entityId: a._id, after: { asset: a.asset }, session });
  });
}

/** Counts for dashboards. */
export async function summary() {
  const [out, unacknowledged, available] = await Promise.all([
    Asset.countDocuments({ status: 'assigned' }),
    AssetAssignment.countDocuments({ open: true, acknowledgedAt: null }),
    Asset.countDocuments({ status: 'available' }),
  ]);
  return { out, unacknowledged, available };
}

export const assetService = { list, cleanAsset, create, detail, assign, returnAsset, setStatus, mine, acknowledge, summary, ASSET_STATUS_BADGES };
