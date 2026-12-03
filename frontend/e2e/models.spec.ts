import { expect, test } from 'playwright/test';
import helpers from '../../contracts/viewer/browser-helpers.json';
import { compareMessageId } from '../src/utils/message-id';
import { messageReferenceSegments, renderMessageReferencesMarkdown } from '../src/utils/message-links';
import { safeAuthenticationCallback, loginLocation } from '../src/utils/auth-continuation';
import reply from '../../contracts/viewer/nested-reply.json';
import {
  composeRouteConditions,
  jobSummary,
  parseRouteConditionsInput,
  splitMultiValue,
  summarize,
  summarizeConditions,
  type JobEntry,
  type RouteEntry,
} from '../src/admin/telegram/model';
import { fmtDuration, fmtTime } from '../src/admin/jobs/model';
import {
  isAmrAsset,
  proxiedAssetUrl,
  proxiedAvatarUrl,
  resolvedAssetUrl,
  shouldProxyAsset,
  retryImageUrl,
} from '../src/utils/assets';
import { MAX_MESSAGE_CONTENT_LENGTH } from '../src/types';
import { buildReplyContent, replyDraftLimit, replyTargetDetails } from '../src/utils/messageReply';
import {
  isWeiboDynamicEmojiUrl,
  parseWeiboEmojiSegments,
  type WeiboEmojiSegment,
} from '../src/utils/weibo-emoji';
import { highlightTextParts, highlightWeiboSegments } from '../src/utils/search-highlights';

const route: RouteEntry = {
  id: 1,
  botId: 2,
  label: '测试规则',
  targetChats: '@alerts',
  keywords: '故障,超时',
  messageTemplate: '',
  enabled: 1,
  filterAccounts: '',
  filterGroups: '',
  filterSenderUids: '100,100',
  filterSenderNames: '值班员',
  commandManaged: 0,
  createdAt: 1,
  updatedAt: 1,
};

test('preserves released MID ordering, citations and saved login callbacks', () => {
  expect([...helpers.messageIds].sort(compareMessageId)).toEqual(helpers.sorted);
  expect(messageReferenceSegments(helpers.text)).toEqual(helpers.segments);
  expect(renderMessageReferencesMarkdown(helpers.text, (id) => '/messages/' + id)).toBe(helpers.markdown);
  for (const { input, safe, login } of helpers.callbacks) {
    expect(safeAuthenticationCallback(input)).toBe(safe);
    expect(loginLocation(input)).toBe(login);
  }
});

test('telegram model parses, deduplicates and composes route conditions', () => {
  expect(splitMultiValue(' a, b\na ')).toEqual(['a', 'b', 'a']);
  expect(parseRouteConditionsInput('故障,故障\nfrom:100\nfrom：值班员')).toEqual({
    keywords: ['故障'],
    senderUids: ['100'],
    senderNames: ['值班员'],
  });
  expect(composeRouteConditions(route)).toBe('故障\n超时\nfrom:100\nfrom:100\nfrom:值班员');
  expect(summarize('a,b', '空')).toBe('a 等 2 项');
  expect(summarizeConditions(route)).toContain('等 5 项');
});

test('telegram delivery summaries handle valid and malformed payloads', () => {
  const job = {
    id: 1,
    routeId: 1,
    routeLabel: '规则',
    botId: 2,
    botLabel: 'Bot',
    targetChat: '@a',
    status: 'sent',
    attempts: 1,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    sentAt: 2,
    alertJson: JSON.stringify({ senderName: '张三', groupName: '产品群', content: '  服务   恢复 ' }),
  } satisfies JobEntry;
  expect(jobSummary(job)).toBe('张三 · 产品群 · 服务 恢复');
  expect(jobSummary({ ...job, alertJson: '{' })).toBe('无法解析告警载荷');
});

test('job formatting covers empty, seconds, minutes and hours', () => {
  expect(fmtTime(undefined)).toBe('—');
  expect(fmtDuration(undefined, undefined, 100)).toBe('—');
  expect(fmtDuration(90, 100, 100)).toBe('10s');
  expect(fmtDuration(0 + 1, 62, 62)).toBe('1m1s');
  expect(fmtDuration(1, 3_662, 3_662)).toBe('1h1m');
});

test('asset URL helpers proxy only protected Weibo resources', () => {
  const image = { assetKey: '1', assetType: 'image', url: 'https://wx1.sinaimg.cn/a.jpg' } as const;
  const link = { assetKey: '2', assetType: 'url', url: 'https://example.com/a.jpg' } as const;
  const message: { messageId: string; accountId: string; groupId: string } = {
    messageId: '1',
    accountId: 'a/b',
    groupId: 'g',
  };
  expect(shouldProxyAsset(image, image.url)).toBe(true);
  expect(shouldProxyAsset(link, link.url)).toBe(false);
  expect(resolvedAssetUrl(image, message)).toContain('/api/ui/assets/proxy?accountId=a%2Fb');
  expect(proxiedAssetUrl('a b', 'https://x/y')).toContain('accountId=a%20b');
  expect(proxiedAvatarUrl('a', 'https://example.com/avatar.jpg')).toBe('https://example.com/avatar.jpg');
});

test('image retries keep account ownership and signed source URLs intact', () => {
  const signed = 'https://wx1.sinaimg.cn/a.jpg?Expires=1234567890&ssig=a%2Bb%3D' satisfies string;
  const source: string = proxiedAssetUrl('a/b', signed);
  const retry: URL = new URL(retryImageUrl(source, 123), 'https://viewer.example');
  expect(retry.searchParams.get('accountId')).toBe('a/b');
  expect(retry.searchParams.get('url')).toBe(signed);
  expect(retry.searchParams.get('refresh')).toBe('123');
  expect(retryImageUrl(source, 124)).not.toBe(retryImageUrl(source, 123));
});

test('asset URL helpers identify AMR filenames and append only the mp3 transcode option', () => {
  const voice = {
    assetKey: 'voice',
    assetType: 'audio',
    url: 'https://wx1.sinaimg.cn/voice',
    title: 'voice.amr',
  } as const;
  const playback: string = proxiedAssetUrl('a', voice.url, {
    transcode: 'mp3',
    filename: voice.title,
  });
  expect(isAmrAsset(voice, voice.url)).toBe(true);
  expect(playback).toContain('transcode=mp3');
  expect(playback).toContain('filename=voice.amr');
});

test('renders legacy Weibo filename emoji tokens from local assets', () => {
  expect(parseWeiboEmojiSegments('之前 [/ee8c92.png] 之后')).toEqual([
    { text: '之前 ' },
    { text: '[/ee8c92.png]', img: '/emoji/ee8c92.png', alt: '[/ee8c92.png]' },
    { text: ' 之后' },
  ]);

  const [png, gif, sprint]: WeiboEmojiSegment[] = parseWeiboEmojiSegments(
    '[/2018new_haha_org.png][/lxhxiudada_org.gif][/2023_sprint_org.png]',
  ).filter((segment) => segment.img);
  expect(png?.img).toBe('/emoji/2018new_haha_org.png');
  expect(gif?.img).toBe('/emoji/lxhxiudada_org.gif');
  expect(sprint?.img).toBe('/emoji/2023_sprint_org.png');
  expect(parseWeiboEmojiSegments('[/jxz_org.gif]')).toEqual([
    { text: '[/jxz_org.gif]', img: '/emoji/jxz_org.gif', alt: '[/jxz_org.gif]' },
  ]);
  expect(parseWeiboEmojiSegments('[/not-downloaded.png]')).toEqual([
    { text: '[/not-downloaded.png]', img: '/api/ui/emojis/not-downloaded.png', alt: '[/not-downloaded.png]' },
  ]);
});

test('renders an unknown legacy filename through the durable emoji endpoint', () => {
  expect(parseWeiboEmojiSegments('之前 [/ee9092.png] 之后')).toEqual([
    { text: '之前 ' },
    { text: '[/ee9092.png]', img: '/api/ui/emojis/ee9092.png', alt: '[/ee9092.png]' },
    { text: ' 之后' },
  ]);
});

test('recognizes only Weibo compic links as dynamic emoji image segments', () => {
  const dynamicUrl =
    'https://photo.weibo.com/h5/comment/compic_id/1022:2305976acf865f8ly1geywlxltceg2074074tbp' satisfies string;
  expect(isWeiboDynamicEmojiUrl(dynamicUrl)).toBe(true);
  expect(isWeiboDynamicEmojiUrl(`${dynamicUrl}?source=chat`)).toBe(false);
  expect(isWeiboDynamicEmojiUrl(`${dynamicUrl}#image`)).toBe(false);
  expect(
    isWeiboDynamicEmojiUrl(
      'https://photo.weibo.com/h5/comment/other/1022:2305976acf865f8ly1geywlxltceg2074074tbp',
    ),
  ).toBe(false);
  expect(
    isWeiboDynamicEmojiUrl(
      'https://photo.example.com/h5/comment/compic_id/1022:2305976acf865f8ly1geywlxltceg2074074tbp',
    ),
  ).toBe(false);
  expect(parseWeiboEmojiSegments(`前 ${dynamicUrl} 后`)).toEqual([
    { text: '前 ' },
    {
      text: dynamicUrl,
      href: dynamicUrl,
      dynamicEmojiUrl: dynamicUrl,
      alt: '微博动态表情',
    },
    { text: ' 后' },
  ]);
  expect(parseWeiboEmojiSegments('普通链接 https://example.com/a.gif')).toEqual([
    { text: '普通链接 ' },
    { text: 'https://example.com/a.gif', href: 'https://example.com/a.gif' },
  ]);
});

test('renders search highlights from safe API offsets without injecting markup', () => {
  const highlights: { field: 'content'; start: number; end: number; matchedText: string }[] = [
    { field: 'content' as const, start: 1, end: 3, matchedText: '辅酶' },
  ];
  expect(highlightTextParts('x辅酶y', highlights, 'content')).toEqual([
    { text: 'x', highlighted: false },
    { text: '辅酶', highlighted: true },
    { text: 'y', highlighted: false },
  ]);
  expect(highlightWeiboSegments('x辅酶[doge]y', highlights)).toEqual([
    { text: 'x', highlighted: false },
    { text: '辅酶', highlighted: true },
    { text: '[doge]', img: '/emoji/2018new_doge02_org.png', alt: '[doge]', highlighted: false },
    { text: 'y', highlighted: false },
  ]);
});

test('message reply formatting matches Weibo and stays within the send limit', () => {
  const short: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: '1',
      accountId: 'a',
      groupId: 'g',
      senderName: ' 张三 ',
      content: ' 原消息 ',
    },
    '媒体消息',
    '图片',
  );
  expect(buildReplyContent(' 收到 ', short)).toBe(
    '「@张三: 原消息 」\n- - - - - - - - - - - - - - -\n 收到 ',
  );

  const nested: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: 'nested',
      accountId: 'a',
      groupId: 'g',
      senderName: '阿尼亚是安妮亞',
      content: '「@拱bot:焊电容只是破解的一环」\n- - - - - - - - - - - - - - -\n对，还需要 exploit',
    },
    '媒体消息',
    '图片',
  );
  expect(buildReplyContent('刚犹豫了半天要不要买', nested)).toBe(
    '「@阿尼亚是安妮亞:「@拱bot:焊电容只是破解的一环」\n- - - - - - - - - - - - - - -\n对，还需要 exploit」\n' +
      '- - - - - - - - - - - - - - -\n刚犹豫了半天要不要买',
  );

  const image: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: '2',
      accountId: 'a',
      groupId: 'g',
      senderName: '楼雨晴Lo',
      content: '分享图片',
      mediaType: 1,
    },
    '媒体消息',
    '图片',
  );
  expect(buildReplyContent('可惜那会没空调', image)).toBe(
    '「@楼雨晴Lo:图片」\n- - - - - - - - - - - - - - -\n可惜那会没空调',
  );

  const long: { quotedContent: string; sender: string } = {
    quotedContent: '原'.repeat(MAX_MESSAGE_CONTENT_LENGTH),
    sender: '张三',
  };
  const draft: string = '回'.repeat(replyDraftLimit(long));
  const content: string = buildReplyContent(draft, long);
  expect(content).toHaveLength(MAX_MESSAGE_CONTENT_LENGTH);
  expect(content).toContain('「@张三:…」\n- - - - - - - - - - - - - - -\n');
  expect(content.endsWith(draft)).toBe(true);
});

test('replying to CADgen keeps the message author distinct from the quoted sender and mention', () => {
  const separator = '\n- - - - - - - - - - - - - - -\n' satisfies string;
  const content: '「我们都算好的，10后被男女对立荼毒更严重」\n- - - - - - - - - - - - - - -\n@懒大王0916 10后马上就要上大学了…[衰]' = `「我们都算好的，10后被男女对立荼毒更严重」${separator}@懒大王0916 10后马上就要上大学了…[衰]`;
  const details: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: '5341626882852367',
      accountId: 'a',
      groupId: 'g',
      senderName: 'CADgen的肉身',
      content: '@懒大王0916 10后马上就要上大学了…[衰]',
      rawJson: { content },
      quote: { sender: '懒大王0916', text: '@懒大王0916 10后马上就要上大学了…[衰]', nested: null },
    },
    '媒体消息',
    '图片',
  );
  expect(details.sender).toBe('CADgen的肉身');
  expect(details.quotedContent).toBe(content);
  expect(buildReplyContent('最早的还要两年吧，一般18岁上大学', details)).toBe(reply.content);
});

test('replies to a nested target using its raw JSON quote content', () => {
  const target: {
    messageId: string;
    accountId: string;
    groupId: string;
    senderName: string;
    content: string;
    rawJson: { content: string };
    quote: {
      sender: string;
      text: string;
      quotedContent: string;
      nested: { sender: null; text: string; nested: null };
    };
  } = {
    messageId: 'nested-quote',
    accountId: 'a',
    groupId: 'g',
    senderName: '教皇_28527',
    content:
      '「giffgaff有信号发短信发不出去是不是就是被干掉了」\n' +
      '- - - - - - - - - - - - - - -\n' +
      '@陈陈想吃西瓜 邮箱有发通知吗',
    rawJson: {
      content:
        '「giffgaff有信号发短信发不出去是不是就是被干掉了」\n' +
        '- - - - - - - - - - - - - - -\n' +
        '@教皇_28527 邮箱有发通知吗',
    },
    quote: {
      sender: '陈陈想吃西瓜',
      text: '@陈陈想吃西瓜 邮箱有发通知吗',
      quotedContent: 'giffgaff有信号发短信发不出去是不是就是被干掉了',
      nested: {
        sender: null,
        text: 'giffgaff有信号发短信发不出去是不是就是被干掉了',
        nested: null,
      },
    },
  };
  const draft = '是的，7.31发了，一直没处理，想着把余额捐了，发不出去短信' satisfies string;
  const expected: string =
    '「@教皇_28527:「giffgaff有信号发短信发不出去是不是就是被干掉了」\n' +
    '- - - - - - - - - - - - - - -\n' +
    '@教皇_28527 邮箱有发通知吗」\n' +
    '- - - - - - - - - - - - - - -\n' +
    draft;
  const details: ReturnType<typeof replyTargetDetails> = replyTargetDetails(target, '媒体消息', '图片');
  expect(buildReplyContent(draft, details)).toBe(expected);

  const fullEnvelopeTarget: {
    quote: {
      sender: string;
      text: string;
      quotedContent: string;
      nested: { sender: null; text: string; nested: null };
    };
    rawJson: { content: string };
    messageId: string;
    accountId: string;
    groupId: string;
    senderName: string;
    content: string;
  } = {
    ...target,
    quote: { ...target.quote, sender: '过期陈陈想吃西瓜' },
    rawJson: {
      content:
        '「@陈陈想吃西瓜:giffgaff有信号发短信发不出去是不是就是被干掉了」\n' +
        '- - - - - - - - - - - - - - -\n' +
        '@教皇_28527 邮箱有发通知吗',
    },
  };
  expect(buildReplyContent(draft, replyTargetDetails(fullEnvelopeTarget, '媒体消息', '图片'))).toBe(
    `「@教皇_28527:${fullEnvelopeTarget.rawJson.content}」\n- - - - - - - - - - - - - - -\n${draft}`,
  );
});

test('preserves the mobile nested reply envelope under the actual message author', () => {
  const separator = '- - - - - - - - - - - - - - -' satisfies string;
  const mobileReply: string = '「@筰也的大哥哥:「nihao」\n' + `${separator}\n22」\n${separator}\n222`;
  const details: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: '5330468976203797',
      accountId: 'a',
      groupId: 'g',
      senderName: '陈陈想吃西瓜',
      content: mobileReply,
      rawJson: { content: mobileReply },
      quote: { sender: null, text: '222', nested: null },
    },
    '媒体消息',
    '图片',
  );

  expect(details.sender).toBe('陈陈想吃西瓜');
  expect(details.quotedContent).toBe(mobileReply);
  expect(buildReplyContent('格式探测', details)).toBe(
    `「@陈陈想吃西瓜:${mobileReply}」\n${separator}\n格式探测`,
  );
});

test('missing author names use their UID, never an inner quoted sender', () => {
  const target: {
    messageId: string;
    accountId: string;
    groupId: string;
    senderUid: string;
    rawJson: { content: string };
    quote: { sender: string; text: string; nested: null };
  } = {
    messageId: '1',
    accountId: 'a',
    groupId: 'g',
    senderUid: '7725290813',
    rawJson: { content: '「@懒大王0916:原话」\n- - - - - - - - - - - - - - -\n回复' },
    quote: { sender: '懒大王0916', text: '回复', nested: null },
  };
  expect(replyTargetDetails(target, '媒体消息', '图片').sender).toBe('7725290813');
  expect(replyTargetDetails({ ...target, senderUid: '' }, '媒体消息', '图片').sender).toBe('');
});

test('preserves the double-opening raw payload used by mobile message 5330469241753292', () => {
  const separator = '- - - - - - - - - - - - - - -' satisfies string;
  const mobileReply: string = '「「@筰也的大哥哥:nihao」\n' + `${separator}\n22」\n${separator}\n2222`;
  const details: ReturnType<typeof replyTargetDetails> = replyTargetDetails(
    {
      messageId: '5330469241753292',
      accountId: 'a',
      groupId: 'g',
      senderName: '陈陈想吃西瓜',
      content: mobileReply,
      rawJson: { content: mobileReply },
      quote: { sender: null, text: '2222', nested: null },
    },
    '媒体消息',
    '图片',
  );

  expect(buildReplyContent('格式探测', details)).toBe(
    '「@陈陈想吃西瓜:「「@筰也的大哥哥:nihao」\n' +
      `${separator}\n22」\n${separator}\n2222」\n${separator}\n格式探测`,
  );
});
