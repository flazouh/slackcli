import { randomUUID } from "node:crypto";

import { Context, Effect, Layer } from "effect";

import { explain } from "../domain/errors.ts";
import type { ChannelNotFound, SlackCallError } from "../domain/errors.ts";
import { fileKind, fileRows, isHuddleTranscript } from "../domain/files.ts";
import type { FileRow } from "../domain/files.ts";
import type { SlackAuth } from "../domain/session.ts";
import {
  mentionedIds,
  messageText,
  readableMessage,
  slackTsToIso,
} from "../domain/message-text.ts";
import {
  ActivityFeedPayload,
  AuthTestPayload,
  ConversationListPayload,
  ConversationViewPayload,
  HistoryPayload,
  PostMessagePayload,
  SearchPayload,
  UsersListPayload,
} from "../domain/slack-schema.ts";
import type {
  ActivityItem,
  SearchMatch,
  SlackChannel,
  SlackFile,
  SlackMessage,
  SlackUser,
} from "../domain/slack-schema.ts";
import {
  activityPeopleIds,
  activityTargets,
  channelLabel,
  editedAt,
  historyRows,
  isChannelLevel,
  mentionRows,
  searchRows,
} from "../domain/rows.ts";
import type { ActivityTarget, MentionRow, MessageRow, SearchRow } from "../domain/rows.ts";
import { searchDay } from "../domain/since.ts";
import { permalink } from "../domain/thread-target.ts";
import type { MessageTarget, ThreadTarget } from "../domain/thread-target.ts";
import { ChannelDirectory } from "./channel-directory.ts";
import { fileReader } from "./slack-files.ts";
import type { FetchedFile, FileTextView, TranscriptView } from "./slack-files.ts";
import { SlackApi, slackCall } from "./slack-api.ts";
import { UserDirectory } from "./user-directory.ts";

export interface ChannelView {
  readonly channel: string;
  readonly rows: ReadonlyArray<MessageRow>;
}

export interface SearchView {
  readonly total: number | undefined;
  readonly rows: ReadonlyArray<SearchRow>;
}

export interface ThreadView {
  readonly channel: string;
  /** Replies in the fetched page, so a clipped view can say what it left out. */
  readonly total: number;
  readonly hasMore: boolean;
  readonly rows: ReadonlyArray<MessageRow>;
}

export interface ActivityView {
  readonly rows: ReadonlyArray<MentionRow>;
}

export interface PostedView {
  readonly channel: string;
  readonly ts: string;
  readonly url: string;
}

export interface UserRow {
  readonly id: string;
  /** The raw syntax that pings this user when pasted into a message. */
  readonly mention: string;
  readonly handle: string;
  readonly realName: string | undefined;
  readonly bot: boolean;
}

export interface UsersView {
  readonly rows: ReadonlyArray<UserRow>;
}

export interface DmRow {
  /** The conversation id that `read` takes. */
  readonly channel: string;
  readonly kind: "dm" | "group";
  /** The other person, or every member of a group DM. */
  readonly with: string;
}

export interface DmsView {
  readonly rows: ReadonlyArray<DmRow>;
}

export interface IdentityView {
  readonly user: string;
  readonly userId: string;
  readonly teamId: string;
  readonly workspace: string | undefined;
  readonly host: string;
  readonly credential: SlackAuth["kind"];
}

export interface HuddleView {
  readonly channel: string;
  readonly url: string;
  /** False when the thread is not one a huddle posted, so nothing else applies. */
  readonly isHuddle: boolean;
  readonly attendees: ReadonlyArray<string>;
  readonly startedAt: string | undefined;
  readonly durationSeconds: number | undefined;
  readonly ended: boolean;
  readonly notes: FileTextView | undefined;
  readonly transcript: TranscriptView | undefined;
  /** "AI notes" and "transcript" when absent, with the reason when a download failed. */
  readonly missing: ReadonlyArray<string>;
}

/** One message in a `since` window, wherever it was found. */
export interface SinceRow {
  readonly channel: string;
  readonly channelId: string;
  /** The thread the message belongs to; the message's own link when it has none. */
  readonly thread: string;
  readonly url: string;
  readonly author: string;
  readonly authorId: string | undefined;
  /** True for the signed-in user's own posts. */
  readonly mine: boolean;
  readonly at: string;
  /**
   * Set when a person edited the message. A row posted before the window is
   * listed only because this falls inside it.
   */
  readonly editedAt?: string | undefined;
  readonly message: string;
  readonly files: ReadonlyArray<FileRow>;
}

export interface SinceView {
  readonly since: string;
  readonly until: string;
  /** Rows dropped because the window held more than the limit; the oldest go first. */
  readonly cut: number;
  readonly rows: ReadonlyArray<SinceRow>;
}

export type ReadError = SlackCallError | ChannelNotFound;

/** Notification kinds where someone addressed the user directly. */
const MENTION_TYPES = ["at_user", "at_user_group", "at_channel", "at_everyone", "keyword"];

/** Everything the Activity tab shows, mentions included. */
const ALL_ACTIVITY_TYPES = [
  ...MENTION_TYPES,
  "thread_v2",
  "message_reaction",
  "bot_dm_bundle",
  "dm",
];

/**
 * The parameters Slack's own client sends to `activity.feed`. The method rejects
 * a request that omits `types` or `mode`, and none of it is documented, so these
 * were read off the browser's own request.
 */
const feedParams = (limit: number, types: ReadonlyArray<string>) => ({
  limit,
  types: types.join(","),
  mode: "chrono_v1",
  archive_only: false,
  unread_only: false,
  priority_only: false,
  is_activity_inbox: true,
});

/** Slack refuses `activity.feed` with `invalid_arguments` above this many items. */
const FEED_PAGE = 50;

const HYDRATE_CONCURRENCY = 8;

/** How many replies after a mention are read to find one of the user's own. */
const REPLIES_AFTER_MENTION = 200;

export interface ActivityOptions {
  /** Keep only items the signed-in user has not posted after, in their thread. */
  readonly unansweredOnly?: boolean;
}

/**
 * `users.list` has no server-side name filter, so pages are scanned locally.
 * The cap keeps an enterprise workspace from turning one lookup into an
 * unbounded crawl; five thousand members covers the workspaces this CLI meets.
 */
const USERS_PAGE = 1000;
const USERS_MAX_PAGES = 5;

/**
 * Matches asked for per search page. Every page asks for the same count,
 * because Slack numbers its pages by it; a session token may still get fewer.
 */
const SEARCH_PAGE = 100;
const SEARCH_MAX_PAGES = 50;
/** One page that covers a typical thread, so the cut happens locally. */
const THREAD_PAGE = 200;

/** Slack's largest `conversations.history` page. */
const HISTORY_PAGE = 200;

/** Direct and group conversations per `users.conversations` page. */
const DM_PAGE = 200;

/** A group DM's name is `mpdm-first--second--third-1`. */
const GROUP_DM_NAME = /^mpdm-(.*)-\d+$/;

/**
 * How far before a `since` window to look for posts that were edited inside it.
 * Slack keeps a message's post time when it is edited, and a bot often posts
 * "Working…" and edits that same message into its answer minutes later.
 */
export const SINCE_LOOKBACK_SECONDS = 6 * 3600;

/** Pages of one thread read for one `since` window. */
const SINCE_THREAD_PAGES = 5;

/** Threads and DMs read for one `since` window, so a busy day stays bounded. */
const SINCE_MAX_CONVERSATIONS = 80;
/** Feed items read for one `since` window: about two weeks of a busy feed. */
const SINCE_FEED_ITEMS = 1000;
const SINCE_ACTIVITY_TYPES = [...MENTION_TYPES, "thread_v2", "dm"];

const THREAD_TS_IN_LINK = /[?&]thread_ts=(\d{10}\.\d{6})/;

export class Slack extends Context.Service<
  Slack,
  {
    readonly read: (
      reference: string,
      limit: number
    ) => Effect.Effect<ChannelView, ReadError>;
    readonly search: (
      query: string,
      limit: number
    ) => Effect.Effect<SearchView, SlackCallError>;
    readonly thread: (
      target: ThreadTarget,
      limit: number
    ) => Effect.Effect<ThreadView, SlackCallError>;
    readonly activity: (
      limit: number,
      scope: "mentions" | "all",
      options?: ActivityOptions
    ) => Effect.Effect<ActivityView, SlackCallError>;
    readonly send: (
      reference: string,
      text: string
    ) => Effect.Effect<PostedView, ReadError>;
    readonly reply: (
      target: ThreadTarget,
      text: string
    ) => Effect.Effect<PostedView, SlackCallError>;
    readonly edit: (
      target: MessageTarget,
      text: string
    ) => Effect.Effect<PostedView, SlackCallError>;
    readonly users: (
      query: string,
      limit: number
    ) => Effect.Effect<UsersView, SlackCallError>;
    readonly whoami: Effect.Effect<IdentityView, SlackCallError>;
    /** Every direct and group conversation the signed-in user is in. */
    readonly dms: Effect.Effect<DmsView, SlackCallError>;
    /** One file's metadata and bytes, fetched with the session's credentials. */
    readonly file: (id: string) => Effect.Effect<FetchedFile, SlackCallError>;
    /** A canvas, transcript or text file as plain text. */
    readonly fileText: (id: string) => Effect.Effect<FileTextView, SlackCallError>;
    readonly huddle: (target: ThreadTarget) => Effect.Effect<HuddleView, SlackCallError>;
    /** Everything around the signed-in user since a Unix time, oldest first. */
    readonly since: (
      sinceSeconds: number,
      limit: number,
      lookbackSeconds?: number
    ) => Effect.Effect<SinceView, SlackCallError>;
  }
>()("slackcli/Slack") {
  static readonly layer: Layer.Layer<
    Slack,
    never,
    SlackApi | ChannelDirectory | UserDirectory
  > = Layer.effect(Slack)(
    Effect.gen(function* () {
      const api = yield* SlackApi;
      const channels = yield* ChannelDirectory;
      const users = yield* UserDirectory;

      /**
       * Every id a batch of messages needs a name for: the authors, and the
       * people those messages mention.
       */
      const peopleIds = (messages: ReadonlyArray<SlackMessage>): ReadonlyArray<string> =>
        messages.flatMap((message) => [
          ...(message.user ? [message.user] : []),
          ...mentionedIds(message),
        ]);

      const oldestTs = (messages: ReadonlyArray<SlackMessage>): string | undefined =>
        messages.reduce<string | undefined>(
          (oldest, message) =>
            oldest === undefined || Number(message.ts) < Number(oldest) ? message.ts : oldest,
          undefined
        );

      /**
       * The history older than `seen`, one page at a time, until the channel
       * messages in hand reach `limit` or Slack says there are no more.
       */
      const olderHistory = Effect.fnUntraced(function* (
        channel: string,
        seen: ReadonlyArray<SlackMessage>,
        hasMore: boolean,
        limit: number
      ) {
        const collected: Array<SlackMessage> = [];
        let more = hasMore;
        let before = oldestTs(seen);
        let held = seen.filter(isChannelLevel).length;
        while (more && before !== undefined && held < limit) {
          const page = yield* api.call(
            slackCall(
              "conversations.history",
              {
                channel,
                latest: before,
                inclusive: false,
                limit: Math.min(HISTORY_PAGE, limit - held),
              },
              HistoryPayload
            )
          );
          if (page.messages.length === 0) break;
          collected.push(...page.messages);
          held += page.messages.filter(isChannelLevel).length;
          before = oldestTs(page.messages);
          more = page.has_more === true;
        }
        return collected;
      });

      const read = Effect.fn("Slack.read")(function* (reference: string, limit: number) {
        const channelId = yield* channels.resolve(reference);

        // `conversations.view` returns the channel, its history, its members and
        // its bots together. It is what the Slack client itself calls, and it
        // replaces a history call plus one users.info per author.
        const view = yield* api.call(
          slackCall(
            "conversations.view",
            { channel: channelId, limit, include_stories: false },
            ConversationViewPayload
          )
        );

        // `conversations.view` returns a full screen of channel messages and
        // thread replies whatever `limit` says. When that screen holds fewer
        // channel messages than asked and Slack has more, older pages follow
        // from `conversations.history`, each starting below the oldest message
        // seen so far. The filter and the count are applied at the end, newest
        // kept.
        const returned = view.history?.messages ?? view.messages ?? [];
        const older = yield* olderHistory(
          channelId,
          returned,
          view.history?.has_more === true,
          limit
        );
        const messages = [...returned, ...older]
          .filter(isChannelLevel)
          .sort((left, right) => Number(right.ts) - Number(left.ts))
          .slice(0, limit);
        const payloadUsers = [...(view.users ?? []), ...(view.bots ?? [])];
        yield* users.seed(payloadUsers);

        const people = yield* users.names(peopleIds(messages));
        const linkHost = yield* api.linkHost;
        const channelNames = yield* channels.names;

        return {
          channel: channelLabel(channelId, channelNames),
          rows: historyRows(messages, { people, channelId, linkHost }),
        } satisfies ChannelView;
      });

      const searchPage = (query: string, page: number) =>
        api.call(
          slackCall(
            "search.messages",
            { query, count: SEARCH_PAGE, page, sort: "timestamp", sort_dir: "desc" },
            SearchPayload
          )
        );

      /**
       * Slack answers search one page per call, and a session token gets at
       * most 20 matches a page whatever `count` asks for. Pages are read
       * until `limit` matches are in hand, Slack has no more, or `stopAt`
       * says the newest-first matches went past what the caller needs.
       */
      const searchMatches = Effect.fnUntraced(function* (
        query: string,
        limit: number,
        stopAt: (oldest: SearchMatch) => boolean = () => false
      ) {
        const matches: Array<SearchMatch> = [];
        let total: number | undefined;
        let pages = 1;
        for (let page = 1; page <= Math.min(pages, SEARCH_MAX_PAGES); page += 1) {
          const found = yield* searchPage(query, page);
          const more = found.messages?.matches ?? [];
          total ??= found.messages?.total;
          pages = found.messages?.paging?.pages ?? pages;
          matches.push(...more);
          yield* users.seed([...Object.values(found.users ?? {}), ...Object.values(found.bots ?? {})]);
          const oldest = matches.at(-1);
          if (more.length === 0 || matches.length >= limit) break;
          if (oldest !== undefined && stopAt(oldest)) break;
        }
        return { total, matches: matches.slice(0, limit) };
      });

      const search = Effect.fn("Slack.search")(function* (query: string, limit: number) {
        const { total, matches } = yield* searchMatches(query, limit);
        const people = yield* users.names(
          matches.flatMap((match) => [
            ...(match.user == null ? [] : [match.user]),
            ...mentionedIds(match),
          ])
        );

        return {
          total,
          rows: searchRows(matches, { people }),
        } satisfies SearchView;
      });

      /**
       * `conversations.replies` pages from the start of a thread, so asking it
       * for 5 gives the first 5. The end of a conversation is what a reader
       * wants, so the thread is fetched whole and cut here, keeping the message
       * that started it.
       */
      const thread = Effect.fn("Slack.thread")(function* (
        target: ThreadTarget,
        limit: number
      ) {
        const replies = yield* api.call(
          slackCall(
            "conversations.replies",
            { channel: target.channel, ts: target.threadTs, limit: THREAD_PAGE },
            HistoryPayload
          )
        );

        const [root, ...rest] = replies.messages;
        const kept =
          root === undefined ? [] : [root, ...rest.slice(Math.max(0, rest.length - limit))];

        const people = yield* users.names(peopleIds(kept));
        const linkHost = yield* api.linkHost;

        return {
          channel: channelLabel(target.channel, yield* channels.names),
          total: rest.length,
          hasMore: replies.has_more ?? false,
          // The reply count belongs on a channel row, where it says "there is more
          // to open". Inside the thread the reader is already looking at it.
          rows: historyRows(kept, { people, channelId: target.channel, linkHost }).map((row) => ({
            ...row,
            replies: undefined,
          })),
        } satisfies ThreadView;
      });

      /**
       * An activity item names a message but rarely carries its text, and a
       * thread bundle does not even name its author. A reply is not in the
       * channel's history, only in its thread, so the two kinds are fetched
       * through different methods; reading them all through history is what left
       * most rows blank.
       */
      const oneMessage = (
        target: ActivityTarget,
        threadTs: string | undefined
      ): Effect.Effect<SlackMessage | undefined, never> => {
        const method = threadTs === undefined ? "conversations.history" : "conversations.replies";
        const params = {
          channel: target.channel,
          latest: target.ts,
          inclusive: true,
          limit: 1,
          ...(threadTs === undefined ? { oldest: target.ts } : { ts: threadTs }),
        };
        const call = slackCall(method, params, HistoryPayload);

        return api.call(call).pipe(
          Effect.map((payload) => payload.messages.find((message) => message.ts === target.ts)),
          // A channel the token cannot read must not lose the rest of the feed.
          Effect.catch(() => Effect.succeed(undefined))
        );
      };

      /**
       * Fills in whatever the feed left out, so everything downstream reads one
       * complete target instead of joining side tables on channel and timestamp.
       */
      const hydrate = (target: ActivityTarget) =>
        Effect.gen(function* () {
          // An empty text is what the feed sends for a file-only message, so it
          // is fetched like a missing one: the files live only on the message.
          if (target.text !== undefined && target.text !== "") return target;

          const inThread = target.threadTs !== undefined && target.threadTs !== target.ts;
          const found =
            (yield* oneMessage(target, inThread ? target.threadTs : undefined)) ??
            // History holds no thread replies, and a reaction item never says the
            // message it points at is one. Asking for the thread at the reply's
            // own timestamp is what Slack answers with that single reply.
            (inThread ? undefined : yield* oneMessage(target, target.ts));

          if (found === undefined) return target;
          return {
            ...target,
            text: messageText(found),
            files: found.files,
            editedTs: found.edited?.ts,
            authorId: target.authorId ?? found.user,
          } satisfies ActivityTarget;
        });

      /**
       * A mention counts as answered when the user posted in its thread after it.
       * A top-level mention is its own thread root, so a reply under it counts
       * too. A thread the token cannot read keeps the mention, so nothing that
       * still needs an answer is hidden.
       */
      const repliedAfter = (target: ActivityTarget, userId: string) =>
        api
          .call(
            slackCall(
              "conversations.replies",
              {
                channel: target.channel,
                ts: target.threadTs ?? target.ts,
                oldest: target.ts,
                limit: REPLIES_AFTER_MENTION,
              },
              HistoryPayload
            )
          )
          .pipe(
            Effect.map((payload) =>
              payload.messages.some(
                (message) => message.user === userId && Number(message.ts) > Number(target.ts)
              )
            ),
            Effect.catch(() => Effect.succeed(false))
          );

      /**
       * Reads the feed page by page through its cursor, newest first, until
       * `maxItems` are in hand, Slack has no more, or a page reaches items
       * older than `oldest`.
       */
      const readFeed = Effect.fnUntraced(function* (
        maxItems: number,
        types: ReadonlyArray<string>,
        oldest?: number
      ) {
        const items: Array<ActivityItem> = [];
        let cursor: string | undefined;
        do {
          const page = yield* api.call(
            slackCall(
              "activity.feed",
              {
                ...feedParams(Math.min(FEED_PAGE, maxItems - items.length), types),
                cursor,
              },
              ActivityFeedPayload
            )
          );
          items.push(...page.items);
          cursor = page.response_metadata?.next_cursor || undefined;
          if (
            oldest !== undefined &&
            activityTargets(page.items).some((target) => Number(target.ts) < oldest)
          ) {
            break;
          }
        } while (cursor !== undefined && items.length < maxItems);
        return items.slice(0, maxItems);
      });

      const activity = Effect.fn("Slack.activity")(function* (
        limit: number,
        scope: "mentions" | "all",
        options: ActivityOptions = {}
      ) {
        const feed = yield* readFeed(limit, scope === "all" ? ALL_ACTIVITY_TYPES : MENTION_TYPES);

        const hydrated = yield* Effect.forEach(activityTargets(feed), hydrate, {
          concurrency: HYDRATE_CONCURRENCY,
        });
        const targets = options.unansweredOnly
          ? yield* Effect.gen(function* () {
              const identity = yield* api.call(slackCall("auth.test", {}, AuthTestPayload));
              const answered = yield* Effect.forEach(
                hydrated,
                (target) => repliedAfter(target, identity.user_id),
                { concurrency: HYDRATE_CONCURRENCY }
              );
              return hydrated.filter((_, index) => !answered[index]);
            })
          : hydrated;

        const people = yield* users.names(targets.flatMap(activityPeopleIds));
        const channelNames = yield* channels.names;
        const linkHost = yield* api.linkHost;

        return {
          rows: mentionRows(targets, {
            people,
            channels: channelNames,
            linkHost,
          }),
        } satisfies ActivityView;
      });

      const post = Effect.fn("Slack.post")(function* (
        channel: string,
        text: string,
        threadTs?: string
      ) {
        const posted = yield* api.call(
          slackCall(
            "chat.postMessage",
            {
              channel,
              text,
              client_msg_id: randomUUID(),
              ...(threadTs ? { thread_ts: threadTs } : {}),
            },
            PostMessagePayload
          )
        );

        const linkHost = yield* api.linkHost;
        const channelNames = yield* channels.names;
        return {
          channel: channelLabel(posted.channel, channelNames),
          ts: posted.ts,
          url: permalink(linkHost, posted.channel, posted.ts),
        } satisfies PostedView;
      });

      const edit = Effect.fn("Slack.edit")(function* (target: MessageTarget, text: string) {
        const edited = yield* api.call(
          slackCall(
            "chat.update",
            { channel: target.channel, ts: target.ts, text },
            PostMessagePayload
          )
        );

        const linkHost = yield* api.linkHost;
        const channelNames = yield* channels.names;
        return {
          channel: channelLabel(edited.channel, channelNames),
          ts: edited.ts,
          url: permalink(linkHost, edited.channel, edited.ts),
        } satisfies PostedView;
      });

      const listUsers = Effect.fn("Slack.users")(function* (query: string, limit: number) {
        const wanted = query.toLowerCase();
        const matches = (user: SlackUser): boolean => {
          if (user.deleted === true) return false;
          if (wanted.length === 0) return true;
          return [
            user.name,
            user.real_name,
            user.profile?.display_name,
            user.profile?.real_name,
          ].some((field) => field !== undefined && field.toLowerCase().includes(wanted));
        };

        const page = (
          cursor: string | undefined,
          found: ReadonlyArray<SlackUser>,
          remaining: number
        ): Effect.Effect<ReadonlyArray<SlackUser>, SlackCallError> =>
          api
            .call(slackCall("users.list", { limit: USERS_PAGE, cursor }, UsersListPayload))
            .pipe(
              Effect.flatMap((payload) => {
                const collected = [...found, ...payload.members.filter(matches)];
                const next = payload.response_metadata?.next_cursor;
                const more =
                  next !== undefined &&
                  next.length > 0 &&
                  remaining > 1 &&
                  collected.length < limit;
                return more ? page(next, collected, remaining - 1) : Effect.succeed(collected);
              })
            );

        const found = yield* page(undefined, [], USERS_MAX_PAGES);
        return {
          rows: found.slice(0, limit).map((user) => ({
            id: user.id,
            mention: `<@${user.id}>`,
            handle: user.name ?? user.id,
            realName: user.profile?.real_name ?? user.real_name,
            bot: user.is_bot ?? false,
          })),
        } satisfies UsersView;
      });

      const groupMembers = (channel: SlackChannel): string => {
        const members = GROUP_DM_NAME.exec(channel.name ?? "")?.[1];
        return members === undefined ? channel.name ?? channel.id : members.split("--").join(", ");
      };

      /**
       * Lists direct and group conversations from `users.conversations`, page by
       * page. The other person in a DM is named from the user directory, one
       * page at a time; a group DM is named from its own `mpdm-` name.
       */
      const dms = Effect.fn("Slack.dms")(function* () {
        const rows: Array<DmRow> = [];
        let cursor: string | undefined;
        do {
          const page = yield* api.call(
            slackCall(
              "users.conversations",
              { types: "im,mpim", exclude_archived: true, limit: DM_PAGE, cursor },
              ConversationListPayload
            )
          );
          const people = yield* users.names(
            page.channels.flatMap((channel) => (channel.is_im && channel.user ? [channel.user] : []))
          );
          rows.push(
            ...page.channels.map((channel): DmRow =>
              channel.is_im
                ? {
                    channel: channel.id,
                    kind: "dm",
                    with: people.get(channel.user ?? "") ?? channel.user ?? channel.id,
                  }
                : { channel: channel.id, kind: "group", with: groupMembers(channel) }
            )
          );
          const next = page.response_metadata?.next_cursor;
          cursor = next !== undefined && next.length > 0 ? next : undefined;
        } while (cursor !== undefined);
        return { rows } satisfies DmsView;
      })();

      const whoami = Effect.fn("Slack.whoami")(function* () {
        const session = yield* api.session;
        const identity = yield* api.call(slackCall("auth.test", {}, AuthTestPayload));

        return {
          user: identity.user ?? identity.user_id,
          userId: identity.user_id,
          teamId: identity.team_id,
          workspace: identity.team,
          host: session.host,
          credential: session.auth.kind,
        } satisfies IdentityView;
      })();

      const { fileInfo, fetchFile, fileText, textOf, transcriptOf } = fileReader(api, users);

      /**
       * A huddle posts one message in its channel and carries its notes canvas
       * and transcript as files: listed on the room, and posted in the thread.
       * Both lists are read, because either can be the only one that has them.
       */
      const huddle = Effect.fn("Slack.huddle")(function* (target: ThreadTarget) {
        const replies = yield* api.call(
          slackCall(
            "conversations.replies",
            { channel: target.channel, ts: target.threadTs, limit: THREAD_PAGE },
            HistoryPayload
          )
        );
        const linkHost = yield* api.linkHost;
        const channel = channelLabel(target.channel, yield* channels.names);
        const url = permalink(linkHost, target.channel, target.threadTs);
        const room = replies.messages.find((message) => message.room !== undefined)?.room;
        const isHuddle =
          room !== undefined ||
          replies.messages.some((message) => message.subtype === "huddle_thread");

        if (!isHuddle) {
          return {
            channel,
            url,
            isHuddle,
            attendees: [],
            startedAt: undefined,
            durationSeconds: undefined,
            ended: false,
            notes: undefined,
            transcript: undefined,
            missing: [],
          } satisfies HuddleView;
        }

        const ids = [
          ...new Set([
            ...(room?.attached_file_ids ?? []),
            ...replies.messages.flatMap((message) => (message.files ?? []).map((file) => file.id)),
          ]),
        ];
        const files = yield* Effect.forEach(
          ids,
          (id) => fileInfo(id).pipe(Effect.catch(() => Effect.succeed(undefined))),
          { concurrency: HYDRATE_CONCURRENCY }
        ).pipe(Effect.map((found) => found.filter((file) => file !== undefined)));

        const canvases = files.filter((file) => fileKind(file) === "canvas");
        const notesFile =
          canvases.find((file) => /huddle notes/i.test(file.title ?? file.name ?? "")) ?? canvases[0];
        // A notes canvas names its transcript even when the thread does not attach it.
        const linkedTranscript = notesFile?.huddle_transcript_file_id;
        const transcriptFile =
          files.find(isHuddleTranscript) ??
          (linkedTranscript === undefined
            ? undefined
            : yield* fileInfo(linkedTranscript).pipe(Effect.catch(() => Effect.succeed(undefined))));

        const missing: Array<string> = [];
        const read = <A>(
          file: SlackFile | undefined,
          label: string,
          readText: (file: SlackFile) => Effect.Effect<A, SlackCallError>
        ) =>
          file === undefined
            ? Effect.sync(() => {
                missing.push(label);
                return undefined;
              })
            : readText(file).pipe(
                Effect.catch((error: SlackCallError) =>
                  Effect.sync(() => {
                    missing.push(`${label} (${explain(error) ?? error._tag})`);
                    return undefined;
                  })
                )
              );

        const notes = yield* read(notesFile, "AI notes", textOf);
        const transcript = yield* read(transcriptFile, "transcript", transcriptOf);
        const attendeeIds = room?.participant_history ?? room?.participants ?? [];
        const people = yield* users.names(attendeeIds);

        return {
          channel,
          url,
          isHuddle,
          attendees: attendeeIds.map((id) => people.get(id) ?? id),
          startedAt: room?.date_start === undefined ? undefined : slackTsToIso(String(room.date_start)),
          durationSeconds:
            room?.date_start !== undefined && room.date_end !== undefined && room.date_end > 0
              ? room.date_end - room.date_start
              : undefined,
          ended: room?.has_ended ?? false,
          notes,
          transcript,
          missing,
        } satisfies HuddleView;
      });

      /**
       * Everything a person needs to have read since a time, in one call: their
       * own posts anywhere (from search), every message in the threads they
       * posted in, were mentioned in or follow (from the activity feed), and
       * their DMs. Each conversation is read once, whole from the window start,
       * so nothing is clipped and replies by others come with it.
       *
       * A message counts when it was posted or edited inside the window. Edits
       * keep the post time, so conversations are found and read from
       * `lookbackSeconds` before the window, and a row from that stretch stays
       * only when Slack says it was edited inside the window.
       */
      const since = Effect.fn("Slack.since")(function* (
        sinceSeconds: number,
        limit: number,
        lookbackSeconds: number = SINCE_LOOKBACK_SECONDS
      ) {
        const until = Date.now() / 1000;
        const readFrom = sinceSeconds - lookbackSeconds;
        const inWindow = (ts: string) => Number(ts) >= sinceSeconds;
        const inReach = (ts: string) => Number(ts) >= readFrom;
        const changedInWindow = (message: SlackMessage) =>
          inWindow(message.ts) || (message.edited !== undefined && inWindow(message.edited.ts));
        const identity = yield* api.call(slackCall("auth.test", {}, AuthTestPayload));

        const ownPosts = searchMatches(
          `from:me after:${searchDay(readFrom)}`,
          SEARCH_PAGE * SEARCH_MAX_PAGES,
          (oldest) => !inReach(oldest.ts)
        ).pipe(Effect.map(({ matches }) => matches.filter((match) => inReach(match.ts))));

        const feed = readFeed(SINCE_FEED_ITEMS, SINCE_ACTIVITY_TYPES, readFrom).pipe(
          Effect.map((items) => activityTargets(items).filter((item) => inReach(item.ts)))
        );

        const [posts, activity] = yield* Effect.all([ownPosts, feed], { concurrency: 2 });

        type Found = { readonly channel: string; readonly root: string; readonly message: SlackMessage };

        // `conversations.replies` pages oldest first, and the look-back puts
        // older replies ahead of the window, so a busy thread is read to its end.
        const readThread = Effect.fnUntraced(function* (channel: string, root: string) {
          const found: Array<Found> = [];
          let cursor: string | undefined;
          for (let page = 0; page < SINCE_THREAD_PAGES; page += 1) {
            const payload = yield* api.call(
              slackCall(
                "conversations.replies",
                { channel, ts: root, oldest: readFrom, limit: THREAD_PAGE, cursor },
                HistoryPayload
              )
            );
            found.push(...payload.messages.map((message) => ({ channel, root, message })));
            cursor = payload.response_metadata?.next_cursor || undefined;
            if (!payload.has_more || cursor === undefined) break;
          }
          return found;
        });

        const readDm = (channel: string) =>
          api
            .call(
              slackCall(
                "conversations.history",
                { channel, oldest: readFrom, limit: THREAD_PAGE },
                HistoryPayload
              )
            )
            .pipe(
              Effect.map((payload) =>
                payload.messages.map((message): Found => ({
                  channel,
                  root: message.thread_ts ?? message.ts,
                  message,
                }))
              )
            );

        // A conversation is a thread (channel + root) or a whole DM (channel
        // only), read once. The ones with a post inside the window go first, so
        // the conversation cap drops look-back reads before anything posted in
        // the window.
        const reads = new Map<string, Effect.Effect<ReadonlyArray<Found>, SlackCallError>>();
        const add = (key: string, read: () => Effect.Effect<ReadonlyArray<Found>, SlackCallError>) => {
          if (!reads.has(key)) reads.set(key, read());
        };
        const addThread = (channel: string | undefined, root: string) => {
          if (channel !== undefined) add(`${channel}:${root}`, () => readThread(channel, root));
        };
        for (const recent of [true, false]) {
          for (const post of posts) {
            if (inWindow(post.ts) !== recent) continue;
            const root = THREAD_TS_IN_LINK.exec(post.permalink ?? "")?.[1] ?? post.ts;
            addThread(post.channel?.id, root);
          }
          for (const item of activity) {
            if (inWindow(item.ts) !== recent) continue;
            if (item.kind === "dm" || item.kind === "bot_dm_bundle") {
              add(item.channel, () => readDm(item.channel));
            } else {
              addThread(item.channel, item.threadTs ?? item.ts);
            }
          }
        }

        const conversations = [...reads.values()]
          .slice(0, SINCE_MAX_CONVERSATIONS)
          // One conversation the token cannot read must not lose the rest.
          .map((read) => read.pipe(Effect.catch(() => Effect.succeed([]))));
        const read = (yield* Effect.all(conversations, { concurrency: HYDRATE_CONCURRENCY })).flat();

        // A post found by search and again in its thread is one message; the
        // thread copy wins because it carries the files.
        const found = new Map<
          string,
          { readonly channel: string; readonly root: string; readonly message: SlackMessage }
        >();
        for (const post of posts) {
          const channel = post.channel?.id;
          if (channel === undefined || !inWindow(post.ts)) continue;
          const root = THREAD_TS_IN_LINK.exec(post.permalink ?? "")?.[1] ?? post.ts;
          const { channel: _where, ...fields } = post;
          found.set(`${channel}:${post.ts}`, {
            channel,
            root,
            message: { ...fields, channel, user: post.user ?? identity.user_id },
          });
        }
        for (const entry of read) {
          if (changedInWindow(entry.message)) {
            found.set(`${entry.channel}:${entry.message.ts}`, entry);
          }
        }

        // An edit is the newest thing that happened to a message, so an edited
        // row sits where the edit happened, not where the post did.
        const changedAt = (message: SlackMessage) => Number(message.edited?.ts ?? message.ts);
        const ordered = [...found.values()].sort(
          (left, right) => changedAt(left.message) - changedAt(right.message)
        );
        const kept = ordered.slice(Math.max(0, ordered.length - limit));

        const people = yield* users.names(kept.flatMap((entry) => peopleIds([entry.message])));
        const linkHost = yield* api.linkHost;
        const channelNames = yield* channels.names;

        return {
          since: new Date(sinceSeconds * 1000).toISOString(),
          until: new Date(until * 1000).toISOString(),
          cut: ordered.length - kept.length,
          rows: kept.map(({ channel, root, message }) => ({
            channel: channelLabel(channel, channelNames),
            channelId: channel,
            thread: permalink(linkHost, channel, root),
            url: permalink(linkHost, channel, message.ts, root),
            author:
              (message.user === undefined ? undefined : people.get(message.user)) ??
              message.username ??
              message.user ??
              "Slack user",
            authorId: message.user,
            mine: message.user === identity.user_id,
            at: slackTsToIso(message.ts),
            editedAt: editedAt(message),
            message: readableMessage(message, people),
            files: fileRows(message.files),
          })),
        } satisfies SinceView;
      });

      return {
        since,
        file: fetchFile,
        fileText,
        huddle,
        read,
        search,
        thread,
        activity,
        users: listUsers,
        whoami,
        dms,
        send: (reference: string, text: string) =>
          channels.resolve(reference).pipe(Effect.flatMap((channel) => post(channel, text))),
        reply: (target: ThreadTarget, text: string) =>
          post(target.channel, text, target.threadTs),
        edit,
      };
    })
  );
}
