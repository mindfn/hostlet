export {
  canonicalPath, comparablePath, createFileLock, interactiveShell, isNativeFileName, linkDirectory, listBrowsers, openBrowser, openNoFollow,
  pickDirectory, pickFiles, protectPrivateDirectory, removePath, removePathSync, renamePath, renamePathSync,
  replaceFile, resolveCommand, revealFile, writeExclusiveFile,
} from '#platform';
export type { Browser } from '#platform';
export { address, addressLink, addressRules, apiPath, conversationAt, elsewhere, topicLink, written } from '../core/address.ts';
export type { ApiPathParamValue, ApiPathParams, ApiPathQuery, ApiPathQueryValue } from '../core/address.ts';
export { archiveMetadata, archivePath, extractTarGz, stripArchiveRoot } from '../core/archive.ts';
export { cleanupPreview, dirVersion, fileVersion, measureEntry, measurePath, measureTree } from '../core/disk-usage.ts';
export type { MeasureTreeOptions, MeasuredEntry, Reclaimable, StorageUsage, TreeUsage } from '../core/disk-usage.ts';
export { writeDocuments } from '../core/documents.ts';
export { ArgsError, FROM_ELSEWHERE, HttpError, HANDLED, OperationReceiptError, operationErrorCause, operationErrorText, sendUserFile, topicField } from '../core/entry.ts';
export { defaultI18n, ljoin, ltext } from '../core/i18n.ts';
export { OWNER_ID } from '../core/members.ts';
export { referenceMark, withFiles } from '../core/messages.ts';
export { stripMentionMarks } from '../core/mentions.ts';
export { array, check, memberArgs, memberInput, object } from '../core/ops.ts';
export { fillRequestSchema, quotaWindowsFor } from '../core/types.ts';
export type { ApprovalInput, FillRequest } from '../core/types.ts';
export { packageRoot } from '../core/package.ts';
export { cleanExternalText, EXCERPT_MARK, shorten, withExcerpts } from '../core/parts.ts';
export {
  inTopicArtifacts, locatorField, parseResource, refResource, resourceField, resourceWithin, topicPathResource,
  topicResource, validateLocator, workResource,
} from '../core/resource.ts';
export { firstLine, firstLineSync, layerEnv, onPath, proxyEnv, proxySecrets, runCommand, runCommandSync, spawnEnv, startChild, withoutProxy } from '../core/spawn.ts';
export { createReadCache } from '../core/read-cache.ts';
export type { ReadCache } from '../core/read-cache.ts';
export { redactText } from '../core/instances.ts';
export { createTopicContext, requireTopic } from '../core/topics.ts';
export { SessionGoneError, TOOL_KINDS, TurnFailureError, isDirRef } from '../core/types.ts';
export type { ToolKind } from '../core/types.ts';
export { errorText, log, newId, readJson, writeJson } from '../core/util.ts';
export { blockText } from './topic-text.ts';
export { sourceChoiceOf, sourceChoices } from './source-choice.ts';
export { Phase, createPartsList, defineHook, measureParts } from './hooks.ts';
export type {
  EventPhase, EventPhases, HandoffBlockedContext, HookEntry, HookInfo, LifecycleHook, LifecyclePhase, LifecyclePhases,
  PartInsertPosition, PartSelector, PartSourceMetric, PartsList, PhaseInfo, PhaseInjection, PhaseMode, PipelinePhase,
  PipelinePhases, PromptPart, SessionContext, SessionEndContext, SessionFingerprintEntry, ToolResultContext, ToolResultNote,
  TopicBaseContext, TopicCapsContext, TopicContext, TurnClue, TurnContext, TurnDispatchedContext, TurnEndContext,
} from './hooks.ts';
export { CAPABILITY_GROUPS } from './capability-groups.ts';
export type { CapabilityCardinality, CapabilityGroup, CapabilityGroupId } from './capability-groups.ts';
export {
  conditionSchema, describeCondition, evaluateCondition, parseConditionPath, readCondition, readConditionPath,
} from './condition.ts';
export { memoryDocumentKey, originOf, resolveSource, whereOf } from './memory-origin.ts';
export { isStrongToken, strongNoteMatch, tokenize } from './memory-text.ts';
export { createMemoryCorpus } from './memory-corpus.ts';
export type { MemoryCorpus, MemoryCorpusChange, MemoryCorpusTarget } from './memory-corpus.ts';
export { mountMemoryPlugin } from './memory-plugin.ts';
export type { MemoryPluginHandle, MemoryPluginOptions } from './memory-plugin.ts';

export { channelSendOutput } from '../core/a2a.ts';
export type { A2A, LiveTurn, PostInput, PostResult, SettledUsage, TurnContinuation, TurnFailureTakeOver, TurnRecord } from '../core/a2a.ts';
export type { BlockedHandoff } from '../core/blocked-handoffs.ts';
export type { Config, ProjectedConfigField, ProjectedConfigGroup } from '../core/config.ts';
export type * from '../core/config-schema.ts';
export type { ApprovalResult, Caller, DeclaredOp, Entry, Op, PolicyEntry, PolicySource, PreparedOp, RemoteFile, Resolver, ResolvedSign, Sign, TopicErrorDetail } from '../core/entry.ts';
export type { Home } from '../core/home.ts';
export type { Lang, LText } from '../core/i18n.ts';
export type { AdapterDetection, AdapterImplementation, ApplyDimension, Instances, KeyProvider, MemberJob, MemberJobs, MemberOptionsProvider, SealableSession, SessionEndInfo, SessionEndReason, StartFingerprints } from '../core/instances.ts';
export type { ExternalChannel, ExternalChannelHandler, ExternalDeliveryOutcome, ExternalParticipant, Participant, MemberAsks, Members, PluginDelivery, PluginMember, PluginMemberAttachment, PluginMemberRegistration, PluginMemberSend, PluginMemberReply } from '../core/members.ts';
export type { Messages, SavedAttachment } from '../core/messages.ts';
export { mentions } from '../../console/sdk-browser/mentions.mjs';
export type { MentionCandidate, MentionParse } from '../../console/sdk-browser/mentions.mjs';
export type { Notice, NoticeAction, NoticeField, NoticeGroup, Notices } from '../core/notices.ts';
export type { FromSchema, Schema } from '../core/ops.ts';
export type { Collection, CollectionChange, CollectionSpec, Push, ScopedCollection } from '../core/push.ts';
export { queryScope } from '../core/push.ts';
export type { Locator, ResourceChange, ResourceLocation, ResourceRef } from '../core/resource.ts';
export type { Child } from '../core/spawn.ts';
export type { TempDirectory } from '../core/storage.ts';
export type { Store } from '../core/store.ts';
export type { ContextBlock, Topics } from '../core/topics.ts';
export type {
  Adapter, ApiKey, AskOption, ClientAccount, ClientAccountStorage, ClientAccountToken, ClientLoginCommand, ClientLoginMethod, ClientLogoutCommand, ClientSession, ResolvedKey, Instance, InstanceContext,
  InstanceEvent, McpServer, Member, Message, Part, QuotaContext, QuotaWindow, Sender, SessionRefresh, SignField,
  StartInput, Topic, TurnAttachment, TurnFailure, TurnInput, Usage,
} from '../core/types.ts';
export type { Action, Capabilities, CapabilityEntry, Ctx, Disposer, Events, Plugin, ServiceCaller, Services, Span, SpanAttributes } from '../runtime/runtime.ts';
export type * from './contracts.ts';
export type { SourceConflict, SourceDecision, SourceDecisions, SourceState } from './source-choice.ts';
export type { Condition, LeafCondition, PathSegment } from './condition.ts';

export { fileMime, sandboxUserContent, SOCKET_HOST, LISTEN_KEY_HEADER } from '../core/entry.ts';
export { findMentions } from '../core/mentions.ts';
export { hasContent, messageGist, visibleInTurn, visibleTo, withoutLeadingAttachments } from '../core/messages.ts';
export { encodedPath } from '../core/resource.ts';
export { ANCHOR_PREVIEW } from '../core/a2a-window.ts';
export type { TurnSummary } from '../core/a2a.ts';
export type { InstanceInfo } from '../core/instances.ts';
export type { DirRef } from '../core/types.ts';
export type { Runtime } from '../runtime/runtime.ts';
