/**
 * Every path-spec module, in one place.
 *
 * `buildOpenApiDoc` calls this after the component walk, so schemas are
 * registered before any operation references them. Adding a domain means
 * adding one line here and one module beside it — and the completeness guard
 * (`tests/guards/openapi-paths-complete.test.ts`) fails for any route file on
 * disk that no module documents AND no baseline entry covers, so a new route
 * cannot go quietly undescribed.
 */
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { registerSecuritySchemes } from './helpers';
import { registerJournalPaths } from './journal.paths';
import { registerFarmTaskPaths } from './farm-tasks.paths';
import { registerFieldOperationPaths } from './field-operations.paths';
import { registerLocationPaths } from './locations.paths';
import { registerGoogleCalendarPaths } from './google-calendar.paths';
import { registerOrthoPaths } from './ortho.paths';
import { registerGrainPaths } from './grain.paths';
import { registerTaskPaths } from './tasks.paths';
import { registerAccountPaths } from './account.paths';
import { registerFarmRiskPaths } from './farm-risk.paths';
import { registerParcelHistoryPaths } from './parcel-history.paths';
import { registerNitrateZonePaths } from './nitrate-zone.paths';
import { registerWaterStripsPaths } from './water-strips.paths';
import { registerParcelSlopePaths } from './parcel-slope.paths';
import { registerParcelLandRulesPaths } from './parcel-land-rules.paths';
import { registerLandscapeFeaturePaths } from './landscape-features.paths';
import { registerSeuExportPaths } from './seu-export.paths';
import { registerStreetSlopePaths } from './street-slope.paths';
import { registerDashboardPaths } from './dashboard.paths';
import { registerExchangeMessagingPaths } from './exchange-messaging.paths';
import { registerTrendsPaths } from './trends.paths';
import { registerExchangeListingPaths } from './exchange-listings.paths';
import { registerCatalogPaths } from './catalog.paths';
import { registerAuthNativePaths } from './auth-native.paths';
import { registerAuthPublicPaths } from './auth-public.paths';
import { registerPublicRegistryPaths } from './public-registry.paths';
import { registerNotificationPaths } from './notifications.paths';
import { registerPlanningPaths } from './planning.paths';
import { registerInventoryPaths } from './inventory.paths';
import { registerAgroPaths } from './agro.paths';
import { registerLunarPaths } from './lunar.paths';
import { registerKnowledgePaths } from './knowledge.paths';
import { registerDeliveryNotePaths } from './delivery-note.paths';
import { registerSoilReportPaths } from './soil-report.paths';
import { registerTablePaths } from './tables.paths';
import { registerFileKindPaths } from './file-kind.paths';
import { registerPhotoHintPaths } from './photo-hint.paths';
import { registerVoicePaths } from './voice.paths';
import { registerKnowledgeArticlePaths } from './knowledge-articles.paths';
import { registerAgroCalendarPaths } from './agro-calendar.paths';
import { registerAgroReferencePaths } from './agro-reference.paths';
import { registerLeasePaths } from './leases.paths';
import { registerCadastreAndReportPaths } from './cadastre-reports.paths';
import { registerFarmProfilePaths } from './farm-profile.paths';
import { registerMeFarmsPaths } from './me-farms.paths';
import { registerMeNewsPreferencesPaths } from './me-news-preferences.paths';
import { registerMeStreamPaths } from './me-stream.paths';
import { registerLibraryPaths } from './library.paths';
import { registerChannelPaths } from './channels.paths';
import { registerReferralPaths } from './referrals.paths';
import { registerDirectMessagePaths } from './direct-messages.paths';
import { registerTrustSafetyPaths } from './trust-safety.paths';
import { registerTelemetryPaths } from './telemetry.paths';
import { registerModerationPaths } from './moderation.paths';
import { registerPromotionsAdminPaths } from './promotions-admin.paths';
import { registerOffersPaths } from './offers.paths';
import { registerPromotionsConsolePaths } from './promotions-console.paths';
import { registerFarmClaimsAdminPaths } from './farm-claims-admin.paths';
import { registerAgroCalendarAdminPaths } from './agro-calendar-admin.paths';
import { registerAgriEventsAdminPaths } from './agri-events-admin.paths';
import { registerModerationConsolePaths } from './moderation-console.paths';
import { registerModerationEvidencePaths } from './moderation-evidence.paths';
import { registerFeatureFlagsAdminPaths } from './feature-flags-admin.paths';
import { registerLaunchAdminPaths } from './launch-admin.paths';
import { registerAccessKeyPaths } from './access-keys.paths';
import { registerAdminMembersPaths } from './admin-members.paths';
import { registerPppRegisterPaths } from './ppp-register.paths';
import { registerFarmBrandPaths } from './farm-brand.paths';
import { registerEpordNoticePaths } from './epord-notice.paths';
import { registerLandOwnerPaths } from './land-owners.paths';
import { registerMapMarkerPaths } from './map-markers.paths';
import { registerTaskTemplatePaths } from './task-templates.paths';
import { registerFarmLogoPaths } from './farm-logo.paths';
import { registerPublicFarmsPaths } from './public-farms.paths';
import { registerPublicMediaPaths } from './public-media.paths';
import { registerPublicIndexTilePaths } from './public-index-tiles.paths';
import { registerDocumentPaths } from './documents.paths';
import { registerMachinePaths } from './machines.paths';
import { registerSessionRevocationPaths } from './session-revocation.paths';
import { registerAssetPaths } from './assets.paths';
import { registerEvidencePaths } from './evidence.paths';
import { registerEvidenceRetentionPaths } from './evidence-retention.paths';
import { registerEvidenceBytesPaths } from './evidence-bytes.paths';
import { registerMzhDocumentPaths } from './mzh-documents.paths';
import { registerIdentityAdminPaths } from './identity-admin.paths';
import { registerOnboardingPaths } from './onboarding.paths';
import { registerCredentialAdminPaths } from './credential-admin.paths';
import { registerTenantConfigPaths } from './tenant-config.paths';
import { registerSharePointPaths } from './sharepoint.paths';
import { registerIntegrationPaths } from './integrations.paths';
import { registerOrgPaths } from './org.paths';
import { registerOpsPaths } from './ops.paths';
import { registerPlatformOpsPaths } from './platform-ops.paths';
import { registerPlatformReviewPaths } from './platform-review.paths';
import { registerPublicReceiverPaths } from './public-receivers.paths';
import { registerBillingAuditPaths } from './billing-audit.paths';
import { registerTenantSettingsPaths } from './tenant-settings.paths';
import { registerTenantReadPaths } from './tenant-reads.paths';

export function registerAllPaths(registry: OpenAPIRegistry): void {
    registerSecuritySchemes(registry);
    registerJournalPaths(registry);
    // The operator path, in the order a field client meets it: the queue,
    // the job it opens from the queue, and the places the job hangs off.
    registerFarmTaskPaths(registry);
    registerFieldOperationPaths(registry);
    registerLocationPaths(registry);
    registerGoogleCalendarPaths(registry);
    registerOrthoPaths(registry);
    registerGrainPaths(registry);
    registerTaskPaths(registry);
    // Not tenant-scoped: the per-user preferences a client reads at launch.
    registerAccountPaths(registry);
    // The Farm Risk screen the native client is porting.
    registerFarmRiskPaths(registry);
    registerParcelHistoryPaths(registry);
    registerNitrateZonePaths(registry);
    registerWaterStripsPaths(registry);
    registerParcelSlopePaths(registry);
    registerParcelLandRulesPaths(registry);
    registerLandscapeFeaturePaths(registry);
    registerSeuExportPaths(registry);
    registerStreetSlopePaths(registry);
    registerDashboardPaths(registry);
    registerExchangeMessagingPaths(registry);
    registerTrendsPaths(registry);
    registerExchangeListingPaths(registry);
    registerCatalogPaths(registry);
    registerAuthNativePaths(registry);
    // What a client reads BEFORE it holds a credential, as opposed to the
    // handshake above that obtains one.
    registerAuthPublicPaths(registry);
    registerPublicRegistryPaths(registry);
    registerNotificationPaths(registry);
    registerPlanningPaths(registry);
    registerInventoryPaths(registry);
    registerAgroPaths(registry);
    registerLunarPaths(registry);
    registerKnowledgePaths(registry);
    registerFileKindPaths(registry);
    registerDeliveryNotePaths(registry);
    registerSoilReportPaths(registry);
    registerTablePaths(registry);
    registerPhotoHintPaths(registry);
    registerVoicePaths(registry);
    registerKnowledgeArticlePaths(registry);
    registerAgroCalendarPaths(registry);
    registerAgroReferencePaths(registry);
    registerLeasePaths(registry);
    registerCadastreAndReportPaths(registry);
    registerFarmProfilePaths(registry);
    registerMeFarmsPaths(registry);
    registerMeNewsPreferencesPaths(registry);
    registerMeStreamPaths(registry);
    registerLibraryPaths(registry);
    registerChannelPaths(registry);
    registerReferralPaths(registry);
    registerDirectMessagePaths(registry);
    registerTrustSafetyPaths(registry);
    registerTelemetryPaths(registry);
    registerModerationPaths(registry);
    registerPromotionsAdminPaths(registry);
    registerOffersPaths(registry);
    registerPromotionsConsolePaths(registry);
    registerFarmClaimsAdminPaths(registry);
    registerAgroCalendarAdminPaths(registry);
    registerAgriEventsAdminPaths(registry);
    registerModerationConsolePaths(registry);
    registerModerationEvidencePaths(registry);
    registerFeatureFlagsAdminPaths(registry);
    registerLaunchAdminPaths(registry);
    registerAccessKeyPaths(registry);
    registerAdminMembersPaths(registry);
    registerPppRegisterPaths(registry);
    registerFarmBrandPaths(registry);
    registerEpordNoticePaths(registry);
    registerLandOwnerPaths(registry);
    registerMapMarkerPaths(registry);
    registerTaskTemplatePaths(registry);
    registerFarmLogoPaths(registry);
    registerPublicFarmsPaths(registry);
    registerPublicMediaPaths(registry);
    registerPublicIndexTilePaths(registry);
    // «Документи» (#2495). APPENDED rather than filed beside the farm
    // profile, and the reason is measured rather than stylistic.
    //
    // `components.schemas` is emitted SORTED, so a module's position cannot
    // move it. `paths` is emitted in REGISTRATION order, so inserting
    // mid-list pushes every later path entry down: 3,880 changed lines in
    // `src/generated/openapi.json` from the middle versus 3,538 from here.
    //
    // Both numbers are mostly a git artifact, not churn — a structured
    // comparison of the two specs shows 3 paths and 6 schemas ADDED, none
    // removed, and every shared schema identical in content. Git's LCS
    // simply aligns repetitive pretty-printed JSON badly. But that file is
    // one ~1 MB document two PRs touching different endpoints already
    // conflict on (see `npm run merge:main`), so the 342 lines are worth
    // not spending.
    registerDocumentPaths(registry);
    registerMachinePaths(registry);
    registerSessionRevocationPaths(registry);
    registerAssetPaths(registry);
    registerEvidencePaths(registry);
    registerEvidenceRetentionPaths(registry);
    registerEvidenceBytesPaths(registry);
    // #3308 — APPENDED, for «Документи»'s measured reason above.
    registerMzhDocumentPaths(registry);
    registerIdentityAdminPaths(registry);
    registerOnboardingPaths(registry);
    registerCredentialAdminPaths(registry);
    registerTenantConfigPaths(registry);
    registerSharePointPaths(registry);
    registerIntegrationPaths(registry);
    registerOrgPaths(registry);
    registerOpsPaths(registry);
    registerPlatformOpsPaths(registry);
    registerPlatformReviewPaths(registry);
    registerPublicReceiverPaths(registry);
    registerBillingAuditPaths(registry);
    registerTenantSettingsPaths(registry);
    registerTenantReadPaths(registry);
}
