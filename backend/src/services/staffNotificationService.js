'use strict';

/**
 * In-app notices to staff members.
 * A failed notice is logged and never undoes the work that caused it.
 */

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { User } = require('../models/User');
const { Notification } = require('../models/Notification');
const { NotificationOutbox } = require('../models/NotificationOutbox');

async function notifyStaff({
  organisationId,
  cafeId = null,
  userIds,
  eventType,
  category = 'OPERATIONS',
  title,
  message,
  deepLink = null,
  sourceModule,
  sourceEntityType,
  sourceEntityId,
  actorUserId = 'SYSTEM',
}) {
  const recipients = [...new Set((userIds || []).filter(Boolean))];
  const stubbed = Notification.insertMany !== mongoose.Model.insertMany;
  if (!recipients.length || (mongoose.connection?.readyState !== 1 && !stubbed)) return;

  try {
    const users = await User.find({ organisationId, userId: { $in: recipients } })
      .select('userId role email name')
      .lean();
    const byId = new Map(users.map((user) => [user.userId, user]));
    const now = new Date();
    const day = now.toISOString().slice(0, 10).replace(/-/g, '');

    const rows = recipients.map((userId) => {
      const user = byId.get(userId);
      const number = String(crypto.randomInt(1e9, 9.9e9));
      return {
        outbox: {
          outboxId: `OUT-${now.getTime()}-${number}`,
          organisationId,
          eventType,
          recipientUserId: userId,
          recipientEmail: user?.email || 'not-recorded@invalid',
          recipientName: user?.name || userId,
          recipientRole: user?.role || 'STAFF',
          templateId: `${eventType}_NOTICE`,
          subject: title,
          renderedSubject: title,
          renderedBody: message,
          // Delivered inside the app, so no email is queued.
          status: 'SENT',
          sentAt: now,
        },
        notice: {
          notificationId: `NT-${day}-${number}`,
          organisationId,
          cafeId,
          eventType,
          category,
          recipientUserId: userId,
          recipientRole: user?.role || 'STAFF',
          title,
          message,
          priority: 'NORMAL',
          channels: ['IN_APP'],
          deepLink,
          sourceModule,
          sourceEntityType,
          sourceEntityId,
          deduplicationKey: `${eventType}:${sourceEntityId}:${userId}:${now.getTime()}`,
          correlationId: `${eventType}-${number}`,
          createdBy: actorUserId || 'SYSTEM',
        },
      };
    });

    await Notification.insertMany(rows.map((row) => row.notice));
    await NotificationOutbox.insertMany(rows.map((row) => row.outbox));
  } catch (error) {
    console.warn(`Staff notice ${eventType} failed:`, error.message);
  }
}

/** The café's managers and the primary master. */
async function listCafeManagerIds({ organisationId, cafeId }) {
  if (mongoose.connection?.readyState !== 1) return [];
  const managers = await User.find({
    organisationId,
    accountStatus: 'ACTIVE',
    $or: [
      { role: 'MASTER', isPrimaryMaster: true },
      { role: 'CAFE_ADMIN', $or: [{ primaryCafeId: cafeId }, { assignedCafeIds: cafeId }] },
    ],
  }).select('userId').lean();
  return managers.map((manager) => manager.userId);
}

module.exports = { notifyStaff, listCafeManagerIds };
