/**
 * The ways out of an account, for a person HELD at `/accept-terms`,
 * `/confirm-age` or `/access-key`.
 *
 * Those holds keep a session off every other page, which is right for using
 * the product and wrong for leaving it: until this existed, a person who did
 * not want to accept the terms, could not declare their age or had no access
 * key could not download their data, ask to be deleted or cancel a deletion
 * from the web, although the routes were already on each hold's allowlist. A
 * way out must never be gated on the condition it escapes.
 *
 * The same two sections `/account/security` renders, not a second copy of
 * either, so the rules for deletion (sole-owner farms, the confirm word, the
 * cancel) are the same wherever it is started. Collapsed by default, so the
 * page's own question stays first — and open when a deletion is pending,
 * because then the cancel is what the person came back for, and the line
 * under the heading says so.
 *
 * The id sits on the item, not the trigger: Radix gives the trigger its own
 * id, which the content region is labelled by.
 */
import { getTranslations } from 'next-intl/server';

import { DELETION_GRACE_DAYS, getAccountDeletionState } from '@/app-layer/usecases/account-erasure';
import { appleLinkState } from '@/app-layer/usecases/apple-link';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';

import { DataExportSection } from './DataExportSection';
import { DeleteAccountSection } from './DeleteAccountSection';

export async function HeldAccountExits({ userId }: { userId: string }) {
    const [t, deletion, apple] = await Promise.all([
        getTranslations('account.held'),
        getAccountDeletionState(userId),
        appleLinkState(userId),
    ]);
    return (
        <Accordion
            type="single"
            collapsible
            defaultValue={deletion ? 'exits' : undefined}
            className="rounded-lg border border-border-subtle"
        >
            <AccordionItem value="exits" density="compact" id="held-account-exits">
                <AccordionTrigger size="sm" className="px-4">
                    <span className="font-medium">{t('title')}</span>
                </AccordionTrigger>
                <AccordionContent size="sm">
                    <div className="space-y-section px-4 pb-4">
                        <p className="text-content-muted">{t(deletion ? 'whyPending' : 'why')}</p>
                        <DataExportSection />
                        <DeleteAccountSection
                            graceDays={DELETION_GRACE_DAYS}
                            initialDeletion={deletion}
                            appleConfirm={apple.canEndOnWeb}
                        />
                    </div>
                </AccordionContent>
            </AccordionItem>
        </Accordion>
    );
}
