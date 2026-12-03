import type { WorldDefinition } from 'cortico/world.ts';
import { CHECKIN_DEFAULTS, type CheckinConfigSection } from './config.ts';
import { CheckinWorld } from './world.ts';

export const CHECKIN: WorldDefinition<CheckinConfigSection> = {
  id: 'checkin',
  label: 'Where Are You',
  defaults: () => ({ ...CHECKIN_DEFAULTS }),
  /**
   * 自描述（契约 v6）。给人和扩展市场看，不进提示词；
   * 内容与 world.ts 的 tools() 保持一致。
   */
  describe: {
    tools: [
      {
        name: 'checkin_note',
        tags: ['write'],
        summary: '记下一件以后要回头问的事',
        description:
          '记下一件以后要回头问的事（他约了人、说要修东西、明天要早起这类）。到点会有人提醒你，' +
          '到那时再决定说不说。别把每句话都记成待办，只记真的会想知道结果的那些。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '要跟进的事，一句短话，写清他哪天说的什么' },
            afterMinutes: {
              type: 'integer',
              minimum: 1,
              maximum: 10080,
              description: '过多少分钟再来提；不给就两小时后',
            },
            context: {
              type: 'string',
              description:
                '当时他的原话或场景，一句。下次问的时候靠它才问得具体；' +
                '已经写在 text 里了就不用重复填',
            },
          },
          required: ['text'],
        },
      },
      {
        name: 'checkin_list',
        tags: ['read'],
        summary: '看还有哪些挂着要跟进的事',
        description: '看现在还有哪些挂着要跟进的事、各自问过几次、什么时候再提；末尾附最近三条有结果的跟进。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
      {
        name: 'checkin_done',
        tags: ['write'],
        summary: '结掉一条跟进（唯一入口）',
        description:
          '这件事有结果了、不用再问，标掉它。也可以用来放弃（他明显不想聊那件事）。' +
          '他说「那条结了」「别再问了」的时候也用它——这是结跟进的唯一入口，面板上没有按钮。' +
          'text 写他随口说的那几个字就行，不要求跟原文一模一样，会挑最像的那条。' +
          '有结果就把结果写进 result——下次遇到同类的事，靠它才知道上次是怎么收场的。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '编号，写前几位就行' },
            text: { type: 'string', description: '或者写这件事里的几个字，按原文找' },
            result: {
              type: 'string',
              description: '结果：他怎么说、事情怎么样了，一句。放弃的就写「没问出来」或「他不想聊」',
            },
          },
        },
      },
      {
        name: 'checkin_activity',
        tags: ['read'],
        summary: '看他现在在电脑前做什么',
        description:
          '看看他现在在电脑前做什么：前台是哪个程序、窗口标题、多久没动键鼠，以及最近一小时换过哪些程序。' +
          '只在真的要接话，或者他问「你看得见我在干嘛吗」的时候用，别每轮都念。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
      {
        name: 'journal_read',
        tags: ['read'],
        summary: '翻自己的心事本',
        description: '翻自己的《心事.md》：上一条写了什么、还有哪些问题没答，顺带列出待跟进的事和最近问出结果的跟进。醒来的时候先看它，别每轮都翻。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
      {
        name: 'journal_append',
        tags: ['write'],
        summary: '往心事本里写一条',
        description:
          '往《心事.md》里写一条：答的是哪个问题、答了什么，今天有没有冒出新问题。醒来时写，一天一条就够。' +
          '太短、或者跟上一模一样会被拒收——那是为了逼自己说点这次真的想到的；' +
          '真什么都没想出来，就写「今天没想法」，这句不算太短，连着写也不会被拒。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            question: { type: 'string', description: '答的是哪一句问题（照抄），或者「今天在想……」' },
            answer: { type: 'string', description: '认真答的那一段，别糊弄；太短会被拒收（「今天没想法」除外）' },
            fresh: { type: 'string', description: '顺带冒出来的新问题，一句；没有就不填' },
          },
          required: ['answer'],
        },
      },
      {
        name: 'checkin_away',
        tags: ['write'],
        summary: '记下离开计划',
        description:
          '他明确说要离开一阵、并给了时长（去上班、出去一趟、几小时后回来）时记下离开计划：' +
          '这期间键鼠动不会被当成回来，也不会再问「人呢」。只说时长、没说去哪也要记。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            minutes: {
              type: 'integer',
              minimum: 1,
              maximum: 10080,
              description: '大概多久回来（分钟）；12 小时填 720',
            },
            reason: { type: 'string', description: '去干什么，一句；可以空' },
            remote: { type: 'boolean', description: '他会不会远程操作这台电脑；只影响文案，不影响判定' },
          },
          required: ['minutes'],
        },
      },
      {
        name: 'checkin_back',
        tags: ['write'],
        summary: '结束离开 / 确认回来',
        description:
          '他说「我回来了」「提前回来了」，或者要取消离开计划时用：结束这一趟离开，推一条回来由头。' +
          '没有离开计划但确实走开过一阵，也可以用来手动收尾。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            note: { type: 'string', description: '顺带记一句：怎么回来的、路上怎么样；可以空' },
          },
        },
      },
      {
        name: 'checkin_plan',
        tags: ['read'],
        summary: '看离开计划',
        description: '看当前离开计划、这一趟问过没有、连续在场多久。他问「你记得我几点回来吗」、或者你拿不准该不该再问时用。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    ],
    events: [
      {
        type: 'checkin.due',
        tags: ['speak'],
        description: '一条跟进到点了：正文写着当初记下的事和现在的时间。',
      },
      {
        type: 'checkin.activity',
        tags: ['speak'],
        description: '一个可以搭话的由头：他在同一个程序前待了很久、他连着戳了两下桌宠、或者他离开一阵子又回来了。',
      },
      {
        type: 'checkin.away',
        tags: [],
        description: '他离开电脑一阵子还没回来：正文写着他走了多久、离开前在做什么，让你自己判断要不要、以及去哪儿问一句。一趟只递一次；递了之后一直没落账，会再补一条只让记账、不许开口的收尾（也只补一次）。',
      },
      {
        type: 'checkin.companion',
        tags: [],
        description:
          '他连着摸了你两下以上，接下来按设置陪一阵（默认十分钟、每两分钟一眼）递他的屏幕（带截图）。第一眼带 speak，后面几眼只是看着，不必每眼都开口。',
      },
      {
        type: 'checkin.wake',
        tags: ['speak'],
        description:
          '醒来了：安静时段结束、或者到了你设的钟点。正文让它翻《心事.md》答一句、再看有没有应过没做的事。安静时段里或人不在时只写不出声。',
      },
      {
        type: 'checkin.plan',
        tags: ['speak'],
        description:
          '离开计划的提醒：计划还没到期但键鼠连续在场够久，问一句是不是提前回来了；或者计划到点还没确认回来，递一条可以说话的关心。安静时段顺延，每种只递一次。',
      },
    ],
  },
  create: (ctx) =>
    new CheckinWorld({
      dataDir: ctx.dataDir,
      cfg: ctx.cfg,
      timezone: ctx.timezone,
      persist: ctx.persist,
      // 只有测试会在 ctx 上塞一个假的「画面指纹」，框架不传这个字段
      print: (ctx as { print?: () => Promise<Uint8Array | null> }).print,
    }),
};
