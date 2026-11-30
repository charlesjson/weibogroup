import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyMessage } from './classifier.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from '../types.js';

test('does not turn an ordinary type-344 message into a system notice', () => {
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    senderUid: 'ordinary-user',
    senderName: 'Why-so-serious99',
    messageType: WEIBO_MESSAGE_TYPES.RECALL,
    subType: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER,
    content:
      '「多年湿疹困扰，皮肤经常痒，所以看到止痒产品很有兴趣，我觉得值得」\n- - - - - - - - - - - - - - -\n湿疹得按湿疹治，乱抹东西可能反而刺激家中',
    rawJson: {
      type: WEIBO_MESSAGE_TYPES.RECALL,
      sub_type: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER,
      media_type: WEIBO_MEDIA_TYPES.TEXT,
      from_uid: 'ordinary-user',
      content:
        '「多年湿疹困扰，皮肤经常痒，所以看到止痒产品很有兴趣，我觉得值得」\n- - - - - - - - - - - - - - -\n湿疹得按湿疹治，乱抹东西可能反而刺激家中',
      from_user: { id: 'ordinary-user', screen_name: 'Why-so-serious99', profile_url: 'u/ordinary-user' },
    },
  });

  assert.deepEqual(classification, { isSystem: false, messageKind: 'user_message' });
});

test('does not infer a system notice from type-322 without a lifecycle payload', () => {
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
    subType: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER,
    content: '「多年湿疹困扰，皮肤经常痒」\n- - - - - - - - - - - - - - -\n湿疹得按湿疹治',
    rawJson: {
      type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      sub_type: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER,
      content: '「多年湿疹困扰，皮肤经常痒」\n- - - - - - - - - - - - - - -\n湿疹得按湿疹治',
      from_user: { id: 'ordinary-user', screen_name: 'Why-so-serious99', profile_url: 'u/ordinary-user' },
    },
  });

  assert.deepEqual(classification, { isSystem: false, messageKind: 'user_message' });
});

test('does not treat a type-322 message with a non-lifecycle template as system', () => {
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    senderUid: 'ordinary-user',
    senderName: '某群友',
    messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
    content: '民用流量价格也涨了，视频网站的宽带费用能给升一点么',
    rawJson: {
      type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      template: '民用流量价格也涨了，视频网站的宽带费用能给升一点么',
      content: '民用流量价格也涨了，视频网站的宽带费用能给升一点么',
      from_uid: 'ordinary-user',
      from_user: { id: 'ordinary-user', screen_name: '某群友' },
    },
  });

  assert.deepEqual(classification, { isSystem: false, messageKind: 'user_message' });
});

test('does not classify a type-322 message with a real sender as system even with lifecycle language', () => {
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    senderUid: 'ordinary-user',
    senderName: '某群友',
    messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
    content: '我今天办了个联通，500m宽带，500分，100g',
    rawJson: {
      type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      content: '我今天办了个联通，500m宽带，500分，100g',
      from_uid: 'ordinary-user',
      from_user: { id: 'ordinary-user', screen_name: '某群友' },
    },
  });

  assert.deepEqual(classification, { isSystem: false, messageKind: 'user_message' });
});

test('still classifies genuine lifecycle notices without a real sender as system', () => {
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
    content: '某群友加入了群',
    rawJson: {
      type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      content: '某群友加入了群',
    },
  });

  assert.deepEqual(classification, { isSystem: true, messageKind: 'system_notice' });
});
