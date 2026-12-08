import type { FastifyInstance } from 'fastify';
import { rootLogger } from '../../logger.js';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute, type RouteContract } from '../contracts/common.js';
import {
  checkDirectMessageBlockContract,
  deleteDirectMessageContract,
  destroyAllPublicDirectMessagesContract,
  fetchDirectMessagesLiveContract,
  fetchGroupMessagesLiveContract,
  getGroupNotificationSettingContract,
  listBilateralFriendsContract,
  listDirectMessageContactsContract,
  listDirectMessagesContract,
  lookupWeiboUserContract,
  markDirectMessageReadContract,
  recallDirectMessageContract,
  recallGroupMessageContract,
  resolveQueryRouteContract,
  resolveShortUrlContract,
  sendDirectMessageContract,
  sendDirectMessageFileContract,
  sendDirectMessageImageContract,
  sendDirectMessageVideoContract,
  sendGroupAttitudeContract,
  sendGroupFileContract,
  sendGroupImageContract,
  sendGroupMessageContract,
  sendGroupVideoContract,
  setConversationPinContract,
  setDirectMessageBlockContract,
  setGroupNotificationSettingContract,
  setPublicDirectMessageBlockContract,
  syncWeiboEmojisContract,
  type AccountGroupParams,
  type AccountParams,
  type DirectMessageContactsQuery,
  type DirectMessageThreadParams,
  type DirectMessageThreadQuery,
  type QueryRouteBoundary,
  type SendDirectMessageBody,
  type SendDirectMessageImageBody,
  type SendGroupAttitudeBody,
  type SendGroupImageBody,
  type SendGroupMessageBody,
} from '../contracts/v1/routes.js';
import {
  recallGroupMessage,
  sendGroupFileMessage,
  sendGroupImageMessage,
  sendGroupTextMessage,
  sendGroupVideoMessage,
  uploadGroupFile,
  uploadGroupImage,
  uploadGroupVideo,
} from '../services/weibo/client.js';
import { requirePrincipal } from '../user-auth.js';

const MAX_IMAGE_BYTES: number = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES: number = 100 * 1024 * 1024;
const MAX_FILE_BYTES: number = 100 * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = 300 satisfies number;

export function registerSendQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  boundary: QueryRouteBoundary,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  const db: typeof context.db = context.db;
  registerContractRoute<{ Params: AccountGroupParams; Body: SendGroupMessageBody }>(
    app,
    resolveQueryRouteContract(boundary, sendGroupMessageContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const { content }: SendGroupMessageBody = request.body;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      rootLogger.info({ accountId, groupId, len: content.length }, 'UI message send');
      const event: Awaited<ReturnType<typeof sendGroupTextMessage>> = await sendGroupTextMessage(
        context,
        accountId,
        groupId,
        content,
        undefined,
        broadcast,
      );
      return { ok: true, event };
    },
  );

  registerContractRoute<{ Params: AccountGroupParams; Body: SendGroupImageBody }>(
    app,
    resolveQueryRouteContract(boundary, sendGroupImageContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const { image, fileName }: SendGroupImageBody = request.body;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      const buffer: Buffer<ArrayBuffer> = Buffer.from(image, 'base64');
      if (buffer.length === 0) {
        return reply
          .code(400)
          .send(createApiError('INVALID_IMAGE', 'Image payload is empty or not valid base64'));
      }
      if (buffer.length > MAX_IMAGE_BYTES) {
        return reply
          .code(413)
          .send(createApiError('IMAGE_TOO_LARGE', `Image exceeds the ${MAX_IMAGE_BYTES} byte limit`));
      }
      rootLogger.info({ accountId, groupId, bytes: buffer.length, fileName }, 'UI image send');
      const fid: string = await uploadGroupImage(context, accountId, groupId, buffer, fileName);
      const event: Awaited<ReturnType<typeof sendGroupImageMessage>> = await sendGroupImageMessage(
        context,
        accountId,
        groupId,
        fid,
        undefined,
        broadcast,
      );
      return { ok: true, event };
    },
  );

  registerContractRoute<{ Params: AccountGroupParams }>(
    app,
    resolveQueryRouteContract(boundary, sendGroupVideoContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      if (!request.isMultipart()) {
        return reply.code(400).send(createApiError('INVALID_CONTENT_TYPE', 'Expected multipart/form-data'));
      }
      const file: Awaited<ReturnType<typeof request.file>> = await request.file({
        limits: { files: 1, fields: 3, parts: 4, fileSize: MAX_VIDEO_BYTES },
      });
      if (!file) {
        return reply.code(400).send(createApiError('NO_FILE', 'No video file provided'));
      }
      if (
        file.fieldname !== 'video' ||
        file.mimetype !== 'video/mp4' ||
        !file.filename.toLowerCase().endsWith('.mp4')
      ) {
        file.file.resume();
        return reply
          .code(400)
          .send(createApiError('INVALID_VIDEO', 'Weibo chat only supports MP4 video files'));
      }
      const width: number = Number((file.fields.width as { value?: unknown } | undefined)?.value);
      const height: number = Number((file.fields.height as { value?: unknown } | undefined)?.value);
      const duration: number = Number((file.fields.duration as { value?: unknown } | undefined)?.value);
      const metadata: { width: number; height: number; duration: number } | undefined =
        Number.isFinite(width) &&
        width > 0 &&
        Number.isFinite(height) &&
        height > 0 &&
        Number.isFinite(duration) &&
        duration > 0 &&
        duration < MAX_VIDEO_DURATION_SECONDS
          ? { width, height, duration }
          : undefined;
      const uploaded: Awaited<ReturnType<typeof uploadGroupVideo>> = await uploadGroupVideo(
        context,
        accountId,
        groupId,
        file.file,
        file.filename,
        file.mimetype,
        metadata,
      );
      try {
        rootLogger.info({ accountId, groupId, bytes: uploaded.bytes, name: file.filename }, 'UI video send');
        const fid: string = await uploaded.send();
        const event: Awaited<ReturnType<typeof sendGroupVideoMessage>> = await sendGroupVideoMessage(
          context,
          accountId,
          groupId,
          fid,
          undefined,
          broadcast,
        );
        return { ok: true, event };
      } finally {
        await uploaded.cleanup();
      }
    },
  );

  registerContractRoute<{ Params: AccountGroupParams }>(
    app,
    resolveQueryRouteContract(boundary, sendGroupFileContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      if (!request.isMultipart()) {
        return reply.code(400).send(createApiError('INVALID_CONTENT_TYPE', 'Expected multipart/form-data'));
      }
      const file: Awaited<ReturnType<typeof request.file>> = await request.file({
        limits: { files: 1, fields: 1, parts: 2, fileSize: MAX_FILE_BYTES },
      });
      if (!file) {
        return reply.code(400).send(createApiError('NO_FILE', 'No file provided'));
      }
      if (file.fieldname !== 'file') {
        file.file.resume();
        return reply.code(400).send(createApiError('NO_FILE', 'Expected multipart field named file'));
      }
      const rawFileName: unknown = (file.fields.fileName as { value?: unknown } | undefined)?.value;
      const fileName: string =
        (typeof rawFileName === 'string' && rawFileName.trim()) || file.filename || 'file';
      const uploaded: Awaited<ReturnType<typeof uploadGroupFile>> = await uploadGroupFile(
        context,
        accountId,
        groupId,
        file.file,
        fileName,
      );
      try {
        rootLogger.info({ accountId, groupId, bytes: uploaded.bytes, name: fileName }, 'UI file send');
        const fid: string = await uploaded.send();
        const event: Awaited<ReturnType<typeof sendGroupFileMessage>> = await sendGroupFileMessage(
          context,
          accountId,
          groupId,
          fid,
          fileName,
          undefined,
          broadcast,
        );
        return { ok: true, event };
      } finally {
        await uploaded.cleanup();
      }
    },
  );

  registerContractRoute<{ Params: AccountGroupParams & { messageId: string } }>(
    app,
    resolveQueryRouteContract(boundary, recallGroupMessageContract),
    {},
    async (request, reply) => {
      const { accountId, groupId, messageId }: typeof request.params = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      rootLogger.info({ accountId, groupId, messageId }, 'UI message recall');
      const event: Awaited<ReturnType<typeof recallGroupMessage>> = await recallGroupMessage(
        context,
        accountId,
        groupId,
        messageId,
        undefined,
        broadcast,
      );
      return { ok: true, event };
    },
  );

  registerContractRoute<{ Params: AccountGroupParams & { messageId: string }; Body: SendGroupAttitudeBody }>(
    app,
    resolveQueryRouteContract(boundary, sendGroupAttitudeContract),
    {},
    async (request, reply) => {
      const { accountId }: typeof request.params = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Attitude reactions require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: AccountParams; Body: SendDirectMessageBody }>(
    app,
    resolveQueryRouteContract(boundary, sendDirectMessageContract),
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: AccountParams; Body: SendDirectMessageImageBody }>(
    app,
    resolveQueryRouteContract(boundary, sendDirectMessageImageContract),
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: AccountParams }>(
    app,
    resolveQueryRouteContract(boundary, sendDirectMessageFileContract),
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: AccountParams; Querystring: DirectMessageContactsQuery }>(
    app,
    resolveQueryRouteContract(boundary, listDirectMessageContactsContract),
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: DirectMessageThreadParams; Querystring: DirectMessageThreadQuery }>(
    app,
    resolveQueryRouteContract(boundary, listDirectMessagesContract),
    {},
    async (request, reply) => {
      const { accountId }: DirectMessageThreadParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  registerContractRoute<{ Params: DirectMessageThreadParams }>(
    app,
    resolveQueryRouteContract(boundary, markDirectMessageReadContract),
    {},
    async (request, reply) => {
      const { accountId }: DirectMessageThreadParams = request.params;
      if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
        return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
      }
      return reply
        .code(501)
        .send(createApiError('NOT_IMPLEMENTED', 'Direct messages require the Go viewer service'));
    },
  );

  const registerGoOnlyAccountRoute = (contract: RouteContract): void => {
    registerContractRoute<{ Params: AccountParams }>(
      app,
      resolveQueryRouteContract(boundary, contract),
      {},
      async (request, reply) => {
        const { accountId }: AccountParams = request.params;
        if (!(await db.accounts.getAccount(accountId, requirePrincipal(request).userId))) {
          return reply.code(404).send(createApiError('ACCOUNT_NOT_FOUND', 'Account not found'));
        }
        return reply
          .code(501)
          .send(createApiError('NOT_IMPLEMENTED', 'This WebIM operation requires the Go viewer service'));
      },
    );
  };

  registerGoOnlyAccountRoute(recallDirectMessageContract);
  registerGoOnlyAccountRoute(sendDirectMessageVideoContract);
  registerGoOnlyAccountRoute(listBilateralFriendsContract);
  registerGoOnlyAccountRoute(lookupWeiboUserContract);
  registerGoOnlyAccountRoute(setConversationPinContract);
  registerGoOnlyAccountRoute(getGroupNotificationSettingContract);
  registerGoOnlyAccountRoute(setGroupNotificationSettingContract);
  registerGoOnlyAccountRoute(checkDirectMessageBlockContract);
  registerGoOnlyAccountRoute(setDirectMessageBlockContract);
  registerGoOnlyAccountRoute(setPublicDirectMessageBlockContract);
  registerGoOnlyAccountRoute(deleteDirectMessageContract);
  registerGoOnlyAccountRoute(destroyAllPublicDirectMessagesContract);
  registerGoOnlyAccountRoute(fetchGroupMessagesLiveContract);
  registerGoOnlyAccountRoute(fetchDirectMessagesLiveContract);
  registerGoOnlyAccountRoute(resolveShortUrlContract);
  registerGoOnlyAccountRoute(syncWeiboEmojisContract);
}
