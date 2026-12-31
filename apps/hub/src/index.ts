export {
	AccountError,
	type AccountPage,
	type AccountRecord,
	NativeAccounts,
} from "./accounts/records.ts";
export {
	type AiInstanceConfiguration,
	type AiInstanceDestination,
	AiInstanceError,
	type AiInstanceErrorCode,
	type AiInstanceFormat,
	type AiInstanceSettings,
	MAX_AI_ENDPOINT_BYTES,
	MAX_AI_SETTINGS_BYTES,
} from "./ai/instances/configuration.ts";
export {
	type BeforeRemoveHandler,
	type BeforeRemoveOptions,
	createInstanceLifecycleRegistry,
	type InstanceDestinationData,
	type InstanceHostsProvider,
	InstanceLifecycleError,
	type InstanceLifecycleRegistrar,
	type InstanceLifecycleRegistry,
	type LifecycleFailure,
} from "./ai/instances/lifecycle.ts";
export type { InstanceLookup } from "./ai/instances/lookup.ts";
export type { NativeAiInstances } from "./ai/instances/service.ts";
export {
	AI_INSTANCE_MIGRATIONS,
	type AiInstance,
	type AiInstanceIdentity,
	type AiInstanceReads,
	type AiInstanceState,
	type AiInstances,
	type DraftingAiInstance,
	MAX_AI_INSTANCES,
	type NewAiInstance,
} from "./ai/instances/store.ts";
export {
	type DraftProvider,
	type DraftProviderCall,
	DraftProviderError,
	type DraftProviderFailure,
} from "./ai/provider.ts";
export type { ProviderCallOrigin } from "./ai/providers/on-demand.ts";
export {
	answerProviderFetch,
	openPluginDraftProvider,
	type PluginDraftProvider,
	type PluginDraftProviderOptions,
	type ProviderCallBroker,
	type ProviderMetadataCall,
} from "./ai/providers/plugin-draft.ts";
export {
	MAX_PROVIDER_STREAM_EVENTS,
	openBoundedProviderStream,
	type ProviderStreamArguments,
	ProviderStreamBoundaryError,
	type ProviderStreamOptions,
	type ProviderStreamProgress,
} from "./ai/providers/streaming.ts";
export {
	AccountReadError,
	type AccountReadErrorCode,
	createNativeAccountReads,
	type NativeAccountReads,
} from "./api/accounts.ts";
export {
	closeFailedNativeDeviceContext,
	type NativeDeviceApiConfig,
	type NativeDeviceApiContext,
	type NativeDeviceContext,
	NativeDeviceContextError,
	type NativeDeviceContextErrorCode,
	type NativeDeviceEndpoint,
	type NativeDeviceMountedRegistration,
	openNativeDeviceApi,
	openNativeDeviceContext,
} from "./api/device/context.ts";
export {
	buildNativeApiOpenApi,
	type NativeApiOpenApiDescriptor,
	type NativeApiOpenApiDocument,
} from "./api/openapi.ts";
export {
	createNativeApiRouter,
	NATIVE_API_ROUTE_DESCRIPTORS,
	type NativeApiErrorCode,
	type NativeApiResponse,
	type NativeApiRouteDescriptor,
	type NativeApiRouter,
} from "./api/router.ts";
export {
	createOwnerSettings,
	OWNER_SETTINGS_MAX_BYTES,
	OwnerSettingsError,
	type OwnerSettingsErrorCode,
	type OwnerSettingsHandle,
	type OwnerSettingsValue,
} from "./api/settings.ts";
export {
	AUDIT_EXPORT_MAX_BYTES,
	AUDIT_EXPORT_MAX_EVENTS,
	AUDIT_VERIFY_BATCH_SIZE,
	AuditChain,
	type AuditExportHead,
	type AuditExportOptions,
	type AuditExportPage,
	type AuditInput,
} from "./audit/chain.ts";
export {
	type AdminOp,
	type AdminOpApproval,
	type AdminOpHandler,
	type AdminOpRegistry,
	type AdminOpResult,
	type AdminOpRun,
	type AdminOpRunOptions,
	type AdminOps,
	type AdminOpsOptions,
	type CliAdminOpRequest,
	createAdminOps,
	runCliAdminOp,
} from "./authz/admin-ops.ts";
export {
	Authorizer,
	assertAuthorizerStore,
	type ConfirmationTarget,
	type RouteGrant,
} from "./authz/authorizer.ts";
export { AuthzError, type AuthzErrorCode, deviceApiError } from "./authz/errors.ts";
export { type NativeDevicePeer, NativeDeviceTls } from "./authz/native-peer.ts";
export { cliConfirmPinScope, pairConfirmPinScope, revokePinScope } from "./authz/scopes.ts";
export {
	GMAIL_CREDENTIAL_MIGRATIONS,
	GMAIL_DELETION_DELAY_MS,
	type GmailCredentialDeadline,
	type GmailCredentialOptions,
	GmailCredentials,
	type GoogleDesktopClient,
} from "./channels/gmail/connection/google-credentials.ts";
export * from "./channels/slack/index.ts";
export { NativeContacts, NativeContactsError } from "./contacts/service.ts";
export * from "./content/ingest.ts";
export {
	type CredentialKindRegistration,
	CredentialKindRegistry,
	type CredentialRecovery,
	CredentialRefusal,
} from "./credentials/registry.ts";
export {
	type CredentialBinding,
	type CredentialDescriptor,
	CredentialError,
	type CredentialKind,
	CredentialRefreshError,
	type CredentialRefreshFailure,
	type CredentialRequest,
	type CredentialUse,
	type CredentialValue,
	CredentialVault,
	type RegisteredCredentialBinding,
} from "./credentials/vault.ts";
export {
	type FrozenRevisionFacts,
	type FrozenRevisionProof,
	NativeDraftFreeze,
} from "./drafts/freeze.ts";
export { normalizeDraftBody, normalizeDraftContent } from "./drafts/normalize.ts";
export {
	type ConsumedDraftDisposition,
	type DraftAppend,
	type DraftBinding,
	type DraftCreation,
	DraftRevisionError,
	type ModelBodyAppend,
	NativeDraftRevisions,
	type NativeRevision,
} from "./drafts/revisions.ts";
export {
	EVENT_KINDS,
	EVENT_MIGRATIONS,
	EVENT_PAGE_SIZE,
	EVENT_RETENTION_MS,
	type EventInput,
	type EventKind,
	EventLog,
	type EventPage,
	type EventPageInput,
	type EventPurgeProgress,
	type EventRecord,
} from "./events/log.ts";
export { SINGLE_OWNER_IDENTITY, singleOwnerIdentity } from "./extensions/free/identity.ts";
export { SINGLE_OWNER_WORKSPACE, singleOwnerWorkspace } from "./extensions/free/workspace.ts";
export {
	ExtensionError,
	type ExtensionErrorCode,
	type ExtensionHost,
	type ExtensionLogEntry,
	type ExtensionModuleInfo,
	type ExtensionStartOptions,
	type ProviderService,
	type RegisteredProvider,
	type SendPolicyDecision,
	startExtensions,
} from "./extensions/index.ts";
export {
	ADMIN_OPERATION_MIGRATIONS,
	NativeAccountModeOperations,
	NativeAdminError,
	type NativeAdminErrorCode,
} from "./identity/admin-operations.ts";
export {
	CHALLENGE_MIGRATIONS,
	ChallengeError,
	type ChallengeErrorCode,
	ChallengeService,
	type ChallengeServiceOptions,
} from "./identity/challenges.ts";
export { ADMIN_CHALLENGE_MIGRATIONS } from "./identity/challenges-admin.ts";
export {
	type ApproverConfirmation,
	type AuthorityState,
	DEVICE_MIGRATIONS,
	type DeviceFacts,
	type DeviceGrant,
	DeviceRegistry,
	type RevocationActor,
} from "./identity/devices.ts";
export { DevicePairingAuthority } from "./identity/devices-pairing.ts";
export { HubIdentity } from "./identity/hub-key.ts";
export type { NativeAccountApprovals } from "./identity/native-account-approvals.ts";
export {
	PinError,
	type PinInitialization,
	type PinProof,
	PinService,
	type PinWallClock,
} from "./identity/pin.ts";
export { WorkDatabase, type WorkScope } from "./jobs/database.ts";
export {
	type DueJobs,
	JOB_KINDS,
	JOB_LEASE_MS,
	JOB_MAX_ATTEMPTS,
	JOB_MAX_HANDLES,
	JOB_MAX_RETRY_MS,
	JOB_MIGRATIONS,
	JOB_RECOVERY_BATCH,
	type Job,
	type JobClock,
	type JobInput,
	type JobKind,
	type JobLease,
	JobQueue,
	type JobSkip,
	type JobState,
} from "./jobs/queue.ts";
export {
	JOB_RECOVERY_MS,
	JOB_RENEW_MS,
	JOB_RUNNER_ACCOUNTS,
	type JobAnswer,
	type JobHandlers,
	type JobReference,
	JobRunner,
	type JobRunnerError,
	type JobRunnerOptions,
	type JobRunnerStatus,
	type LeasedJobHandler,
	type SelfClaimingJobHandler,
} from "./jobs/runner.ts";
export { WorkError } from "./jobs/values.ts";
export {
	type Clock,
	checkWait,
	type DeadlineResult,
	isAbortError,
	MAX_WAIT_MS,
	nextTick,
	systemClock,
	type TimeoutSignal,
	type TimerClock,
	timeoutSignal,
	withDeadline,
} from "./kernel/clock.ts";
export type {
	HubApprovalWindow,
	HubCallHandle,
	HubCallOperation,
	HubComposed,
	HubComposition,
	HubCompositionAdapter,
	HubCompositionContext,
	HubCompositionEntry,
	HubCompositionPlugin,
	HubCompositionRuntime,
	HubReviewPorts,
	HubReviewSubject,
	HubStateAsk,
	HubStateCaller,
} from "./kernel/composition.ts";
export { HUB_COMPOSITION_RUNTIME } from "./kernel/composition-runtime.ts";
export {
	type ControlChannel,
	ControlChannelError,
	type ControlChannelErrorCode,
} from "./kernel/control.ts";
export {
	admitDataFolder,
	type DataFolder,
	type DataFolderOptions,
	isKnownSyncedPath,
} from "./kernel/data-directory.ts";
export { type KeyPurpose, MasterKey } from "./kernel/master-key.ts";
export {
	type InitialMaterial,
	receiveSidecarInput,
	type SidecarControl,
	type SidecarFaultCode,
	type SidecarInput,
	type SidecarInputCode,
	SidecarInputError,
	type SidecarInputOptions,
	type SidecarInputState,
	type SidecarResumed,
	type SidecarStop,
	type SidecarStopReason,
} from "./kernel/sidecar-input.ts";
export { type HubControlOptions, openHubControl } from "./lifecycle/hub-control.ts";
export {
	createLifecycleJobRunner,
	type LifecycleJobRunnerOptions,
} from "./lifecycle/job-runner.ts";
export {
	checkLaunch,
	type LaunchCheck,
	type LaunchInput,
	StartupRefusal,
	type StartupRefusalCode,
} from "./lifecycle/preflight.ts";
export {
	createLifecycleScheduler,
	type LifecycleSchedulerOptions,
} from "./lifecycle/scheduler.ts";
export {
	assertHubSessionAdmission,
	type HubSession,
	HubSessionError,
	type HubSessionErrorCode,
	type HubSessionOptions,
	openHubSession,
} from "./lifecycle/session.ts";
export type { HubSessionComposition } from "./lifecycle/session-composition.ts";
export {
	bindSidecarResumes,
	type SidecarResumeCode,
	SidecarResumeError,
} from "./lifecycle/sidecar-resume.ts";
export {
	bindSidecarShutdown,
	SIDECAR_SHUTDOWN_MS,
	SidecarShutdownError,
	type SidecarShutdownErrorCode,
	type SidecarShutdownOptions,
	type SidecarShutdownReport,
} from "./lifecycle/sidecar-stop.ts";
export {
	type ClaimPermit,
	createHubLifecycle,
	HUB_DRAIN_MS,
	type HubLifecycle,
	HubLifecycleError,
	type HubLifecycleErrorCode,
	type HubLifecycleSession,
	type HubState,
	type HubStopReport,
	type MaintenanceLease,
} from "./lifecycle/state.ts";
export { type NativeStorageOptions, openNativeStorage } from "./native-storage.ts";
export {
	createNativeProposalProviders,
	type NativeProposalProviderSet,
} from "./outbox/proposal-providers.ts";
export {
	NATIVE_OUTBOX_DEFAULT_TTL_MS,
	NATIVE_OUTBOX_DEFAULT_UNDO_MS,
	NativeOutboxProposals,
	type NativeOutboxSettings,
	type NativeProposalFacts,
	type NativeProposalInput,
	type NativeProposalProviders,
	type NativeProposalRecord,
	OUTBOX_MIGRATIONS,
	tallyApprovals,
} from "./outbox/propose.ts";
export { ProposalError, type ProposalErrorCode } from "./outbox/propose-errors.ts";
export {
	assertNativeSendRenderMatches,
	captureNativeSendRender,
	MAX_NATIVE_SEND_BODY_BYTES,
	type NativeBuiltinSendInput,
	type NativeRenderedSend,
	NativeSendRenderError,
	nativeSendRenderProjection,
	renderNativeBuiltinSend,
} from "./outbox/renderers/index.ts";
export {
	SchedulerLoop,
	type SchedulerLoopError,
	type SchedulerLoopOptions,
	type SchedulerStatus,
	type SchedulerTick,
	type TickContext,
	type TickReason,
} from "./outbox/scheduler-loop.ts";
export { SchedulerError, type SchedulerErrorCode } from "./outbox/scheduler-ports.ts";
export {
	scheduleAt,
	schedulingAvailable,
	type WallScheduleInput,
} from "./outbox/scheduler-time.ts";
export {
	APPROVAL_MIGRATIONS,
	SendApprovalVerifier,
	type SendApprovalVerifierOptions,
} from "./outbox/verifier.ts";
export type {
	SendApprovalPolicy,
	SendApprovalPolicyInput,
	SendApprovalPolicyResult,
} from "./outbox/verifier-types.ts";
export {
	type ActivePluginInstance,
	activePluginInstance,
	PluginActivationError,
	type PluginActivationErrorCode,
	type PluginActivations,
	type PluginApprovals,
	type PluginReview,
} from "./plugins/activation/index.ts";
export {
	type AiCandidateRequest,
	type AiMetadataVerifierInput,
	type AiProfileRegistration,
	type AiProfileRegistry,
	type AiProviderSettings,
	type AiRequestBinding,
	type AiRequestBindingWithoutNetwork,
	type AiVerifierInput,
	aiRequestEndpoint,
	beginMessagesMetadataCall,
	builtinRegistrations,
	captureAiRequestInputs,
	captureResponsesMetadataInputs,
	closeMessagesMetadataCall,
	createAiProfileRegistry,
	createBuiltinAiProfileRegistry,
	type MessagesMetadataBindingWithoutNetwork,
	type MessagesMetadataCall,
	type MessagesMetadataCallBinding,
	type ResponsesMetadataBindingWithoutNetwork,
	snapshotVerifiedAiRequest,
	verifyAiRequest,
	verifyCapturedAiRequest,
} from "./plugins/broker/ai/index.ts";
export {
	type AddressFacts,
	type AddressLocality,
	addressFacts,
	BLOCKED_LOOPBACK_PORTS,
	canonicalAddress,
	captureEgressPolicy,
	classifyEndpoint,
	createPinnedHttpsConnection,
	type EgressPolicy,
	type EndpointClassification,
	egressHost,
	egressPort,
	HUB_DENIED_PORTS,
	type PinnedAddress,
	type PinnedHttpsConnection,
	publicAddress,
	resolveEgress,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "./plugins/broker/network/index.ts";
export {
	createProviderHttpBroker,
	type ProviderHttpBroker,
	ProviderHttpError,
	type ProviderHttpStream,
	type ProviderNativeCurrentnessFence,
	type ProviderStreamSink,
} from "./plugins/broker/provider-http.ts";
export {
	createProductionProviderBroker,
	type GuardedProviderBroker,
	type ProductionProviderBrokerOptions,
} from "./plugins/broker/provider-production.ts";
export {
	BUNDLED_PLUGIN_IDS,
	type BundledPluginId,
	type BundledPluginPin,
	type InstalledPlugin,
	openPluginInstaller,
	PluginInstallError,
	type PluginInstaller,
	type PluginInstallerOptions,
} from "./plugins/installer/index.ts";
export {
	openPluginRegistry,
	PLUGIN_REGISTRY_MIGRATIONS,
	type PluginRecord,
	type PluginRecordState,
	type PluginRegistry,
	PluginRegistryError,
	type PluginRegistryErrorCode,
	type PluginRegistryOptions,
	type PluginSelection,
} from "./plugins/registry/index.ts";
export {
	captureProviderConsentTarget,
	NativeProviderConsent,
	PROVIDER_CONSENT_MIGRATIONS,
	PROVIDER_CONSENT_VERSION,
	type ProviderConsentAcknowledgement,
	type ProviderConsentTarget,
	ProviderPolicyError,
	providerConsentPinScope,
} from "./policy/consent.ts";
export { installNativeBackup } from "./recovery/backup-install.ts";
export {
	closeNativeBackupPreparation,
	type NativeBackupPreparation,
	type NativeBackupPreparationInput,
	NativeBackupRestoreError,
	type NativeBackupRestoreErrorCode,
	prepareNativeBackup,
	resetNativeBackupAuthority,
} from "./recovery/backup-restore.ts";
export { HubStore, type SqlReader, type SqlTransaction, type StoreOptions } from "./store/store.ts";
export * from "./sync/apply.ts";
export * from "./sync/chat-store.ts";
export * from "./sync/cursors.ts";
export * from "./sync/engine.ts";
export * from "./sync/jobs.ts";
export * from "./sync/pages.ts";
export * from "./sync/parsed.ts";
export * from "./sync/raw-store.ts";
export * from "./sync/thread.ts";
