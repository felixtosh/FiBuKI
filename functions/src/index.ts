import { initializeApp } from "firebase-admin/app";

// Initialize Firebase Admin
initializeApp();

// Export partner matching functions
export { onPartnerCreate } from "./matching/onPartnerCreate";
export { onPartnerUpdate } from "./matching/onPartnerUpdate";
export { matchPartners } from "./matching/matchPartners";
export { learnPartnerPatterns } from "./matching/learnPartnerPatterns";
export { learnPartnerCategoryPatterns } from "./matching/learnPartnerCategoryPatterns";
export { searchExternalPartners } from "./matching/searchExternalPartners";
export { learnBillingCycleCallable as learnBillingCycle } from "./matching/learnBillingCycle";
export { scheduledLearnBillingCycles } from "./matching/scheduledBillingCycleLearn";
export { scheduledMailHeaderScan } from "./precision-search/mailHeaderScan";
export { scheduledTimedReceiptSearch } from "./precision-search/timedReceiptSearch";
export { learnScoringWeightsCallable as learnScoringWeights } from "./matching/learnScoringWeights";

// Export analytics functions
export { analyzeMatchAccuracyCallable as analyzeMatchAccuracy } from "./analytics/analyzeMatchAccuracy";
export { exportMatchIntelligenceCallable as exportMatchIntelligence } from "./analytics/exportMatchIntelligence";

// Export category matching functions
export { matchCategories } from "./matching/matchCategories";
export { onCategoryCreate } from "./matching/onCategoryCreate";
export { onCategoryUpdate } from "./matching/onCategoryUpdate";
export { onTransactionUpdate } from "./matching/onTransactionUpdate";
// The admin report of suspect learned email domains (#606).
export { listEmailDomainSuspectsCallable as listEmailDomainSuspects } from "./fileConnections/emailDomainSuspects";
// Partner email learning's callables (#631).
export {
  addEmailDomainToPartnerCallable as addEmailDomainToPartner,
  removeEmailPatternFromPartnerCallable as removeEmailPatternFromPartner,
} from "./partners/emailLearningCallables";
// The No-document Categories module's callables (#629, #630).
export {
  assignNoReceiptCategoryCallable as assignNoReceiptCategory,
  assignReceiptLostCategoryCallable as assignReceiptLostCategory,
  migrateNoReceiptCategoryRefsCallable as migrateNoReceiptCategoryRefs,
  removeNoReceiptCategoryCallable as removeNoReceiptCategory,
  removePartnerFromNoReceiptCategoryCallable as removePartnerFromNoReceiptCategory,
  retriggerNoReceiptCategoriesCallable as retriggerNoReceiptCategories,
  seedNoReceiptCategoriesCallable as seedNoReceiptCategories,
  setNoReceiptCategoryForTransactionsCallable as setNoReceiptCategoryForTransactions,
} from "./noReceiptCategories/callables";
// Stored category lessons a restart left, and their retries (#848)
export { processCategoryLessons } from "./noReceiptCategories/lessons";

// Export user data update/create triggers (re-calculates file counterparties & syncs identity partners)
export { onUserDataUpdate, onUserDataCreated } from "./matching/onUserDataUpdate";

// Export learning queue functions
export {
  queuePartnerForLearning,
  processLearningQueue,
  triggerLearningNow,
} from "./matching/learningQueue";

// Export admin functions
export { generatePromotionCandidates } from "./admin/generatePromotionCandidates";
export { syncPresetPartnersCallable as syncPresetPartners } from "./admin/syncPresetPartners";
export { fixIsCompleteFlagCallable as fixIsCompleteFlag } from "./admin/fixIsCompleteFlag";
export {
  aggregateGlobalInsightsCallable as aggregateGlobalInsights,
  scheduledAggregateGlobalInsights,
} from "./admin/aggregateGlobalInsights";
export {
  listAllUsers,
  setUserOverride,
  switchTesterPlan,
  adminDeleteUser,
} from "./admin/userManagement";
export { impersonateUser } from "./admin/impersonateUser";
export {
  setBenchmarkMemberCallable as setBenchmarkMember,
  buildBenchmarkVersionCallable as buildBenchmarkVersion,
  listBenchmarkVersionsCallable as listBenchmarkVersions,
  deleteBenchmarkVersionCallable as deleteBenchmarkVersion,
} from "./benchmark/benchmarkCallables";
export {
  submitChatFeedbackCallable as submitChatFeedback,
  listChatTracesCallable as listChatTraces,
} from "./chat/chatTraceCallables";

// Export import functions
export { matchColumns } from "./import/matchColumns";

// Export file extraction functions
export { extractFileData, extractFileDataOnUndelete } from "./extraction/extractFileData";
export { retryFileExtraction } from "./extraction/retryExtraction";
export { bulkRetryExtraction } from "./extraction/bulkRetryExtraction";

// Export file-partner matching functions
export { matchFilePartner } from "./matching/matchFilePartner";

// Export file-transaction matching functions
export { matchFileTransactions } from "./matching/matchFileTransactions";
export { findTransactionMatchesForFile } from "./matching/findTransactionMatches";
export { findFileMatchesForTransactionCallable as findFileMatchesForTransaction } from "./matching/findFileMatches";
export {
  getCombinedMatchesCallable as getCombinedMatches,
  acceptCombinedMatchCallable as acceptCombinedMatch,
  rejectCombinedMatchCallable as rejectCombinedMatch,
} from "./matching/combinedMatchCallables";
export { findPartnerBatchTransactionsCallable as findPartnerBatchTransactions } from "./matching/findPartnerBatchTransactions";
export { matchFilesForPartner } from "./matching/matchFilesForPartner";

// Export orphaned file processing (fallback for stuck files)
export { processOrphanedFiles } from "./matching/processOrphanedFiles";

// Export AI helper functions
export { generateFileSearchQuery } from "./ai/generateFileSearchQuery";
export { lookupCompany, lookupByVatId } from "./ai/lookupCompany";

// Export Gmail sync functions
export {
  processGmailSyncQueue,
  onSyncQueueCreated,
} from "./gmail/gmailSyncQueue";
export { onMailServiceConnected, onMailServiceReconnected } from "./gmail/onMailServiceConnected";
export { onTransactionsImported, onDraftImportCompleted } from "./gmail/onTransactionsImported";
export { onTransactionsImportedCompanyCheck } from "./matching/onTransactionsImportedCompanyCheck";
export { onDraftImportCompletedCompanyCheck } from "./matching/onTransactionsImportedCompanyCheck";
export { searchGmailCallable } from "./gmail/searchGmailCallable";
export {
  listFolderChoicesCallable as listFolderChoices,
  setFolderIntegrationFolderCallable as setFolderIntegrationFolder,
  updateFolderIntegrationSettingsCallable as updateFolderIntegrationSettings,
  syncFolderIntegrationCallable as syncFolderIntegration,
  disconnectFolderIntegrationCallable as disconnectFolderIntegration,
  syncFolderIntegrations,
} from "./folder-sync/folderIntegrationCallables";
// One IMAP attachment / message body for the manual attach path (#245)
export {
  getMailAttachmentCallable as getMailAttachment,
  getMailBodyCallable as getMailBody,
} from "./mail/mailMessageCallables";

// Export precision search functions
export {
  processPrecisionSearchQueue,
  onPrecisionSearchQueueCreated,
} from "./precision-search/precisionSearchQueue";
export { onGmailSyncComplete } from "./precision-search/onGmailSyncComplete";
export { generateSearchQueriesCallable } from "./precision-search/generateSearchQueriesCallable";
export { scoreAttachmentMatchCallable } from "./precision-search/scoreAttachmentMatchCallable";
export { scoreFileTransactionMatchCallable as scoreFileTransactionMatch } from "./matching/scoreFileTransactionMatchCallable";
export { refreshTransactionMatchesCallable as refreshTransactionMatches } from "./matching/refreshTransactionMatchesCallable";
export { catchUpPartnerMatchingCallable as catchUpPartnerMatching } from "./matching/catchUpPartnerMatching";
export { onGlobalPartnerWritten } from "./matching/partnerCatalogVersion";
export { convertHtmlToPdfCallable as convertHtmlToPdf } from "./precision-search/convertHtmlToPdfCallable";

// Export inbound email functions
export { receiveInboundEmail, testInboundEmail } from "./email-inbound/receiveEmail";
export { resetInboundDailyLimits } from "./email-inbound/resetDailyLimits";
export {
  createInboundEmailAddressCallable as createInboundEmailAddress,
  updateInboundEmailAddressCallable as updateInboundEmailAddress,
  regenerateInboundEmailAddressCallable as regenerateInboundEmailAddress,
  deleteInboundEmailAddressCallable as deleteInboundEmailAddress,
} from "./email-inbound/inboundAddressCallables";

// Export auth functions
export {
  setAdminClaim,
  listAdmins,
} from "./auth/setAdminClaim";
export { validateRegistration, markInviteUsed } from "./auth/validateRegistration";
export { submitAccessRequest, approveAccessRequest, dismissAccessRequest } from "./auth/accessRequests";
export { setOpenSeatsCallable as setOpenSeats } from "./auth/openSeats";
export { getOpenSeatsCallable as getOpenSeats } from "./auth/getOpenSeats";
export { sendInviteNotificationCallable as sendInviteNotification } from "./auth/sendInviteNotificationCallable";
export { previewEmailCallable as previewEmail } from "./auth/previewEmail";
export { sendTestEmailCallable as sendTestEmail } from "./auth/sendTestEmail";
export { migrateUserData, checkMigrationStatus } from "./auth/migrateUserData";

// Export MFA functions
export {
  generateBackupCodes,
  verifyBackupCode,
  getMfaStatus,
  recordMfaSuccess,
  adminResetMfa,
  generatePasskeyRegistrationOptions,
  verifyPasskeyRegistration,
  generatePasskeyAuthOptions,
  verifyPasskeyAuth,
  deletePasskey,
  updateTotpStatus,
  setUserPassword,
} from "./auth/mfaFunctions";

// ============================================================================
// DATA OPERATIONS - All mutations go through Cloud Functions
// ============================================================================

// Transaction operations
export {
  updateTransactionCallable as updateTransaction,
  bulkUpdateTransactionsCallable as bulkUpdateTransactions,
  deleteTransactionsBySourceCallable as deleteTransactionsBySource,
  acceptReceiptOnlyCallable as acceptReceiptOnly,
  acceptPartialPaymentCallable as acceptPartialPayment,
  rollbackTransactionCallable as rollbackTransaction,
  addCashPaymentCallable as addCashPayment,
  addCashPaymentFromFileCallable as addCashPaymentFromFile,
  correctCashPaymentCallable as correctCashPayment,
  deleteCashPaymentCallable as deleteCashPayment,
} from "./transactions";

// Invoicing operations
export {
  createInvoiceCallable as createInvoice,
  updateInvoiceCallable as updateInvoice,
  issueInvoiceCallable as issueInvoice,
  regenerateInvoicePdfCallable as regenerateInvoicePdf,
  duplicateInvoiceCallable as duplicateInvoice,
  cancelInvoiceCallable as cancelInvoice,
  undoIssueInvoiceCallable as undoIssueInvoice,
  deleteInvoiceCallable as deleteInvoice,
  createInvoiceShareLinkCallable as createInvoiceShareLink,
  revokeInvoiceShareLinkCallable as revokeInvoiceShareLink,
  listInvoicesCallable as listInvoices,
  getInvoiceCallable as getInvoice,
  onFileConnectionCreatedSyncInvoice,
  onFileConnectionDeletedSyncInvoice,
} from "./invoicing";

// File operations
export {
  createFileCallable as createFile,
  updateFileCallable as updateFile,
  assignPartnerToFileCallable as assignPartnerToFile,
  removePartnerFromFileCallable as removePartnerFromFile,
  updateFileExtractedFieldsCallable as updateFileExtractedFields,
  deleteFileCallable as deleteFile,
  restoreFileCallable as restoreFile,
  purgeFilesCallable as purgeFiles,
  splitFileCallable as splitFile,
  dismissSplitSuggestionCallable as dismissSplitSuggestion,
  markFileAsNotInvoiceCallable as markFileAsNotInvoice,
  unmarkFileAsNotInvoiceCallable as unmarkFileAsNotInvoice,
  markFileAsCopyCallable as markFileAsCopy,
  unmarkFileAsCopyCallable as unmarkFileAsCopy,
  makeFileTheOriginalCallable as makeFileTheOriginal,
  backfillCopySuggestionsCallable as backfillCopySuggestions,
  connectFileToTransactionCallable as connectFileToTransaction,
  disconnectFileFromTransactionCallable as disconnectFileFromTransaction,
  dismissTransactionSuggestionCallable as dismissTransactionSuggestion,
  undismissTransactionSuggestionCallable as undismissTransactionSuggestion,
  unrejectFileFromTransactionCallable as unrejectFileFromTransaction,
  backfillFileTypesCallable as backfillFileTypes,
  backfillFileEntityNamesCallable as backfillFileEntityNames,
} from "./files";

// What was filed for a UVA period, and how a later run compares (#564)
export {
  markUvaPeriodFiledCallable as markUvaPeriodFiled,
  getUvaFiledStatusCallable as getUvaFiledStatus,
} from "./reports/uvaFiledRecords";

// The business identity: the one writer of users/{uid}/settings/userData (#632)
export { saveIdentityCallable as saveIdentity } from "./identity/saveIdentityCallable";

// Invoice Corrections: the link to the File each one corrects (#564)
export {
  linkCorrectionCallable as linkCorrection,
  unlinkCorrectionCallable as unlinkCorrection,
  getCorrectionCallable as getCorrection,
  backfillCorrectionLinksCallable as backfillCorrectionLinks,
} from "./corrections/correctionCallables";

// Receipt Links: a Receipt counts once with the invoice it pays (#571, ADR-0012)
export {
  linkReceiptCallable as linkReceipt,
  unlinkReceiptCallable as unlinkReceipt,
  getReceiptLinkCallable as getReceiptLink,
  backfillReceiptPairsCallable as backfillReceiptPairs,
} from "./receiptPairs/receiptPairCallables";

// Import operations
export {
  bulkCreateTransactionsCallable as bulkCreateTransactions,
  createImportRecordCallable as createImportRecord,
  applyImportRemapCallable as applyImportRemap,
  createDraftImportCallable as createDraftImport,
  updateDraftMappingsCallable as updateDraftMappings,
  deleteDraftImportCallable as deleteDraftImport,
  deleteImportRecordCallable as deleteImportRecord,
  cleanupExpiredDrafts,
} from "./imports";

// Partner operations
export {
  createUserPartnerCallable as createUserPartner,
  updateUserPartnerCallable as updateUserPartner,
  deleteUserPartnerCallable as deleteUserPartner,
  mergeUserPartnersCallable as mergeUserPartners,
  assignPartnerToTransactionCallable as assignPartnerToTransaction,
  removePartnerFromTransactionCallable as removePartnerFromTransaction,
  setPartnerBillingCycleCallable as setPartnerBillingCycle,
  backfillPartnerNameEntitiesCallable as backfillPartnerNameEntities,
} from "./partners";

// Source operations
export {
  createSourceCallable as createSource,
  updateSourceCallable as updateSource,
  deleteSourceCallable as deleteSource,
  getBalanceAtDateCallable as getBalanceAtDate,
  getAccountBalancesCallable as getAccountBalances,
  getBankAccountsNoLongerInUseCallable as getBankAccountsNoLongerInUse,
  backfillSourcePartnersCallable as backfillSourcePartners,
} from "./sources";

// Worker operations
export { triggerFileMatchingWorkerCallable as triggerFileMatchingWorker } from "./workers/triggerFileMatchingWorker";
export { runReceiptSearchForTransactionCallable as runReceiptSearchForTransaction } from "./workers/runReceiptSearchForTransaction";

// Workflow callables (deterministic secret-sauce strategies, invocable from all four personas)
export { findReceiptForTransactionCallable as findReceiptForTransaction } from "./workflows/findReceiptForTransactionCallable";

// FX reference rates (ECB feed refresh — § 20 Abs 6 UStG method 2)
export { scheduledRefreshEcbRates } from "./fx/refreshEcbRates";
export { cleanupOAuth } from "./oauth/cleanupOAuth";

// Report operations
export {
  generateUvaXmlCallable as generateUvaXml,
  generateUvaPdfCallable as generateUvaPdf,
  calculateUvaCallable as calculateUva,
  prepareUvaFilingCallable as prepareUvaFiling,
} from "./reports";

// Automation registry (for admin page)
export { getAutomationsCallable as getAutomations } from "./automation";

// User data export operations
export {
  requestUserExportCallable as requestUserExport,
  processUserExportOnCreate,
  processUserExportScheduled,
  cleanupExpiredExports,
} from "./user-export";

// User data import operations
export {
  validateUserImportCallable as validateUserImport,
  executeUserImportCallable as executeUserImport,
  processUserImportOnUpdate,
} from "./user-import";

// User account operations
export { deleteUserAccountCallable as deleteUserAccount } from "./user/deleteUserAccountCallable";
export { scheduleAccountDeletionCallable as scheduleAccountDeletion } from "./user/scheduleAccountDeletionCallable";
export { cancelAccountDeletionCallable as cancelAccountDeletion } from "./user/cancelAccountDeletionCallable";
export { processPendingDeletions } from "./user/processPendingDeletions";

// BMD NTCS export operations
export {
  requestBmdExportCallable as requestBmdExport,
  processBmdExportOnCreate,
} from "./bmd-export";

// FinanzOnline WebService operations
export {
  saveFinanzOnlineCredentialsCallable as saveFinanzOnlineCredentials,
  testFinanzOnlineConnectionCallable as testFinanzOnlineConnection,
  deleteFinanzOnlineCredentialsCallable as deleteFinanzOnlineCredentials,
} from "./finanzonline/credentialCallables";
export { submitUvaToFinanzOnlineCallable as submitUvaToFinanzOnline } from "./finanzonline/submitUvaCallable";

// finAPI banking integration (legacy - use syncBankTransactions instead)
export { syncFinapiTransactions } from "./finapi/syncCallable";

// Banking operations (new - with orphan handling and full deduplication)
export {
  syncBankTransactionsCallable as syncBankTransactions,
  cleanupOrphanedTransactionsCallable as cleanupOrphanedTransactions,
  createBankingConnectionCallable as createBankingConnection,
  initiateBankConnectionCallable as initiateBankConnection,
  updateBankingConnectionCallable as updateBankingConnection,
  deleteBankingConnectionCallable as deleteBankingConnection,
  createApiSourceCallable as createApiSource,
  updateSourceApiConfigCallable as updateSourceApiConfig,
  listBankInstitutionsCallable as listBankInstitutions,
} from "./banking";

// API key management (for external integrations)
export {
  createApiKeyCallable as createApiKey,
  listApiKeysCallable as listApiKeys,
  revokeApiKeyCallable as revokeApiKey,
} from "./api-keys";

// Billing operations
export {
  createCheckoutSessionCallable as createCheckoutSession,
  createPortalSessionCallable as createPortalSession,
  addAICreditsCallable as addAICredits,
  updateOverageSettingsCallable as updateOverageSettings,
  switchPlanCallable as switchPlan,
  getPlanPricingCallable as getPlanPricing,
  stripeWebhook,
} from "./billing";
export { updateAutomationModeCallable as updateAutomationMode } from "./billing/updateAutomationMode";

// Browser recipe operations
export { saveBrowserRecipeCallable as saveBrowserRecipe } from "./browser/saveBrowserRecipe";
export { updateBrowserRecipeCallable as updateBrowserRecipe } from "./browser/updateBrowserRecipe";
export { deleteBrowserRecipeCallable as deleteBrowserRecipe } from "./browser/deleteBrowserRecipe";
export { migrateInvoiceSourcesCallable as migrateInvoiceSources } from "./browser/migrateInvoiceSources";

// Card reconciliation operations (processReconciliation is now a utility called from onTransactionUpdate)
export {
  confirmReconciliationCallable as confirmReconciliation,
} from "./reconciliation/confirmReconciliation";
export {
  rejectReconciliationCallable as rejectReconciliation,
} from "./reconciliation/rejectReconciliation";

// Investment operations
export {
  bulkCreateTradesCallable as bulkCreateTrades,
  matchInvestmentColumns,
  calculateFifoCallable as calculateFifo,
  calculateCapitalGainsSummaryCallable as calculateCapitalGainsSummary,
} from "./investments";

// Billing addon operations
export {
  activateInvestmentsAddonCallable as activateInvestmentsAddon,
  deactivateInvestmentsAddonCallable as deactivateInvestmentsAddon,
} from "./billing/investmentsAddon";
export {
  activateBmdExportAddonCallable as activateBmdExportAddon,
  deactivateBmdExportAddonCallable as deactivateBmdExportAddon,
} from "./billing/bmdExportAddon";
export {
  activatePrioritySupportAddonCallable as activatePrioritySupportAddon,
  deactivatePrioritySupportAddonCallable as deactivatePrioritySupportAddon,
} from "./billing/prioritySupportAddon";

// Community chat (Telegram): membership gated on a paying, linked account
export {
  telegramWebhook,
  communityMembershipSweep,
  getTelegramLinkStatusCallable as getTelegramLinkStatus,
  createTelegramLinkCallable as createTelegramLink,
  unlinkTelegramCallable as unlinkTelegram,
} from "./community/telegramCommunity";

// Onboarding operations
export {
  initOnboardingCallable as initOnboarding,
  syncOnboardingCallable as syncOnboarding,
  updateOnboardingCallable as updateOnboarding,
} from "./onboarding/onboardingCallables";

// Country expansion operations
export {
  backCountryCallable as backCountry,
  activateCountryCallable as activateCountry,
  refundCountryBackersCallable as refundCountryBackers,
  seedCountryExpansionCallable as seedCountryExpansion,
} from "./expand";

// Referral operations
export {
  getReferralCodeCallable as getReferralCode,
  applyReferralCodeCallable as applyReferralCode,
  getReferralStatsCallable as getReferralStats,
} from "./referral";

// Growth / attribution operations (GTM Phase 1)
export {
  recordSignupAttributionCallable as recordSignupAttribution,
} from "./growth";

// Digest email operations
export {
  sendWeeklyDigest,
  unsubscribeDigest,
  updateDigestPreferenceCallable as updateDigestPreference,
  updateEmailPreferenceCallable as updateEmailPreference,
} from "./digest";

// Fiscal Years (#794)
export {
  getFiscalYearsCallable as getFiscalYears,
  updateFiscalYearsCallable as updateFiscalYears,
} from "./fiscalYears/fiscalYearsCallables";
// Asking before importing untracked fiscal years, and the hint for untracked Files (#805)
export {
  previewUntrackedImportCallable as previewUntrackedImport,
  getUntrackedFilesHintCallable as getUntrackedFilesHint,
  dismissUntrackedFilesHintCallable as dismissUntrackedFilesHint,
} from "./fiscalYears/untrackedImportCallables";

// UI language (#168)
export { updateUserLocaleCallable as updateUserLocale } from "./users/updateUserLocale";

// Budget warning unsubscribe
export { unsubscribeBudgetWarnings } from "./billing/unsubscribeBudgetWarnings";

// Custom password reset email
export { sendPasswordResetCallable as sendPasswordReset } from "./auth/sendPasswordResetCallable";

// MCP HTTP API (for OpenClaw, Claude Desktop, ChatGPT, etc.)
export { mcpApi, mcpToolsList, mcpSse } from "./mcp-api";
// The same tools with the User's login session: what the chat assistant's
// tools with an MCP twin run (#616).
export { runToolCallable as runTool } from "./tools/runToolCallable";
export { oauthMetadata, oauthRegister, oauthToken, oauthClientInfo } from "./oauth/oauthHttp";
export { createOAuthAuthorizationCallable as createOAuthAuthorization } from "./oauth/oauthCallable";
