'use client';

/**
 * Create / edit one event in the GLOBAL catalogue (#3078).
 *
 * ## Times are typed as BULGARIAN wall clock, whatever the browser's zone
 *
 * «10:00 in Plovdiv» means 10:00 in Bulgaria to every farm that reads it. The
 * date comes from `<DatePicker>` (a UTC-midnight LABEL, per its contract) and
 * the time from a plain `HH:MM` field; `farmWallClockToInstant` turns the pair
 * into the instant using `Europe/Sofia`'s offset on THAT day, so an event in
 * July is +3 and one in January +2 without anybody doing arithmetic. The edit
 * path runs the inverse, `farmWallClockOf`, so opening an event shows the
 * times it was typed with — not the browser's local rendering of them.
 *
 * ## What the client checks, and what it leaves to the server
 *
 * Shape only: a title, a start date, well-formed times, end not before start,
 * and an `https://` link. The SERVER sanitises (Epic C.5) and re-checks every
 * one of these; the client copy exists so the owner is told in Bulgarian next
 * to the field rather than by a toast. A refusal the client did not predict
 * still renders, from its error code.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { DatePicker, parseYMD, toYMD } from '@/components/ui/date-picker';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import { AGRI_EVENT_CATEGORIES, type AgriEventCategory } from '@/app-layer/schemas/agri-event.schemas';
import { ApiClientError, apiPatch } from '@/lib/api-client';
import { type FormStartValues, onlySaid, startDay, startText } from '@/lib/assistant/form-start';
import { farmWallClockOf, farmWallClockToInstant, WALL_TIME_PATTERN } from '@/lib/calendar-day-key';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

export interface AgriEventRow {
    id: string;
    title: string;
    description: string | null;
    category: string;
    startsAt: string;
    endsAt: string | null;
    place: string | null;
    url: string | null;
}

/** The `ag.events.cat*` key each curated category already renders under. */
export const CATEGORY_LABEL_KEY: Record<AgriEventCategory, 'catFair' | 'catTraining' | 'catWebinar' | 'catSubsidy'> = {
    fair: 'catFair',
    training: 'catTraining',
    webinar: 'catWebinar',
    'subsidy-deadline': 'catSubsidy',
};

interface FormState {
    title: string;
    category: AgriEventCategory;
    startDate: Date | null;
    startTime: string;
    endDate: Date | null;
    endTime: string;
    place: string;
    url: string;
    description: string;
}

type FieldErrors = Partial<Record<'title' | 'startDate' | 'startTime' | 'endTime' | 'endDate' | 'url', string>>;

const DEFAULT_START = '09:00';
const DEFAULT_END = '17:00';

function isCategory(v: string): v is AgriEventCategory {
    return (AGRI_EVENT_CATEGORIES as readonly string[]).includes(v);
}

function initialState(event: AgriEventRow | null): FormState {
    if (!event) {
        return {
            title: '',
            category: 'fair',
            startDate: null,
            startTime: DEFAULT_START,
            endDate: null,
            endTime: DEFAULT_END,
            place: '',
            url: '',
            description: '',
        };
    }
    const start = farmWallClockOf(event.startsAt);
    const end = event.endsAt ? farmWallClockOf(event.endsAt) : null;
    return {
        title: event.title,
        category: isCategory(event.category) ? event.category : 'fair',
        startDate: parseYMD(start.dayKey),
        startTime: start.time,
        // A one-day event with an end time is stored with an end ON the start
        // day; showing that day in «Крайна дата» is accurate, not noise.
        endDate: end ? parseYMD(end.dayKey) : null,
        endTime: end?.time ?? DEFAULT_END,
        place: event.place ?? '',
        url: event.url ?? '',
        description: event.description ?? '',
    };
}

/** What the assistant was told (#3891), over an empty form or a saved event. */
function filledState(event: AgriEventRow | null, said: FormStartValues): FormState {
    const before = initialState(event);
    const category = startText(said, 'category');
    const startDate = startDay(said, 'startDate');
    // A one-day event that moves takes its end along: only the day was said.
    const movesWhole = startDate !== undefined && toYMD(before.endDate) === toYMD(before.startDate);
    return {
        ...before,
        ...(movesWhole && before.endDate ? { endDate: startDate } : {}),
        ...onlySaid<FormState>({
            title: startText(said, 'title'),
            category: category !== undefined && isCategory(category) ? category : undefined,
            startDate,
            startTime: startText(said, 'startTime'),
            endDate: startDay(said, 'endDate'),
            endTime: startText(said, 'endTime'),
            place: startText(said, 'place'),
            url: startText(said, 'url'),
            description: startText(said, 'description'),
        }),
    };
}

/**
 * The wire body, or the field errors that stop it being sent.
 *
 * Exported so the rendered test can assert the Sofia conversion on the exact
 * value that is POSTed rather than on what a field displays.
 */
export function buildAgriEventBody(
    s: FormState,
): { ok: true; body: Record<string, unknown> } | { ok: false; errors: FieldErrors } {
    const errors: FieldErrors = {};
    if (!s.title.trim()) errors.title = 'errTitle';
    const startKey = toYMD(s.startDate);
    if (!startKey) errors.startDate = 'errStartDate';
    if (!WALL_TIME_PATTERN.test(s.startTime)) errors.startTime = 'errTime';
    const endKey = toYMD(s.endDate);
    if (!WALL_TIME_PATTERN.test(s.endTime)) errors.endTime = 'errTime';
    const url = s.url.trim();
    if (url && !/^https:\/\/\S+$/i.test(url)) errors.url = 'errUrl';
    if (Object.keys(errors).length > 0 || !startKey) return { ok: false, errors };

    const startsAt = farmWallClockToInstant(startKey, s.startTime);
    // No end DATE means a one-day event that ends at the end time on its start
    // day — an exhibition that closes at 17:00 has stopped being «upcoming» at
    // 17:00, which is when every farm's calendar should drop it.
    const endsAt = farmWallClockToInstant(endKey ?? startKey, s.endTime);
    if (endsAt < startsAt) return { ok: false, errors: { endTime: 'errEndBeforeStart' } };

    return {
        ok: true,
        body: {
            title: s.title.trim(),
            category: s.category,
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
            place: s.place.trim() || null,
            url: url || null,
            description: s.description.trim() || null,
        },
    };
}

export function AgriEventFormModal({
    open,
    setOpen,
    event,
    starting,
    onSaved,
}: {
    open: boolean;
    setOpen: React.Dispatch<React.SetStateAction<boolean>>;
    /** `null` creates; a row edits it. */
    event: AgriEventRow | null;
    /** Values the assistant prepared, for the person to check. */
    starting?: FormStartValues;
    onSaved: () => void;
}) {
    const t = useTranslations('agriEventsConsole');
    const tCat = useTranslations('ag.events');
    const tErr = useTranslations('errors');
    const apiUrl = useTenantApiUrl();
    const writeKey = useWriteKey();

    const [state, setState] = React.useState<FormState>(() =>
        starting ? filledState(event, starting) : initialState(event),
    );
    const [errors, setErrors] = React.useState<FieldErrors>({});
    const [apiError, setApiError] = React.useState<string | null>(null);
    const [submitting, setSubmitting] = React.useState(false);

    // No re-seed effect: the console MOUNTS this modal only while it is open,
    // keyed on the event id, so the initializer above runs once per opening
    // and a background refetch of the list cannot overwrite what the owner
    // is typing.

    const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
        setState((prev) => ({ ...prev, [key]: value }));

    const categoryOptions: ComboboxOption[] = AGRI_EVENT_CATEGORIES.map((c) => ({
        value: c,
        label: tCat(CATEGORY_LABEL_KEY[c]),
    }));

    const onSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (submitting) return;
        const built = buildAgriEventBody(state);
        if (!built.ok) {
            setErrors(built.errors);
            return;
        }
        setErrors({});
        setApiError(null);
        setSubmitting(true);
        try {
            if (event) {
                await apiPatch(apiUrl(`/admin/agri-events/${encodeURIComponent(event.id)}`), built.body);
            } else {
                await writeKey.post(apiUrl('/admin/agri-events'), built.body);
            }
            onSaved();
            setOpen(false);
        } catch (err) {
            const code = err instanceof ApiClientError ? err.code : null;
            setApiError(code && tErr.has(code) ? tErr(code) : t('saveFailed'));
        } finally {
            setSubmitting(false);
        }
    };

    const heading = event ? t('editTitle') : t('newTitle');
    const description = event ? t('editDescription') : t('newDescription');
    const err = (k: keyof FieldErrors) => (errors[k] ? t(errors[k] as 'errTitle') : undefined);

    return (
        <Modal
            showModal={open}
            setShowModal={setOpen}
            size="lg"
            title={heading}
            description={description}
            preventDefaultClose={submitting}
        >
            <Modal.Header title={heading} description={description} />
            <Modal.Form onSubmit={onSubmit}>
                <Modal.Body>
                    <FilledByAssistant shown={starting !== undefined} />
                    {apiError ? (
                        <div
                            className="mb-4 rounded-lg border border-border-error bg-bg-error px-3 py-2 text-sm text-content-error"
                            id="agri-event-form-error"
                            role="alert"
                        >
                            {apiError}
                        </div>
                    ) : null}
                    <div className="space-y-default">
                        <FormField label={t('fieldTitle')} error={err('title')} required>
                            <Input
                                id="agri-event-title-input"
                                value={state.title}
                                onChange={(e) => set('title', e.target.value)}
                                placeholder={t('fieldTitlePlaceholder')}
                                autoComplete="off"
                                maxLength={300}
                            />
                        </FormField>

                        <FormField label={t('fieldCategory')}>
                            <Combobox
                                id="agri-event-category-input"
                                name="category"
                                options={categoryOptions}
                                selected={categoryOptions.find((o) => o.value === state.category) ?? null}
                                setSelected={(o) => {
                                    if (o && isCategory(o.value)) set('category', o.value);
                                }}
                                matchTriggerWidth
                                buttonProps={{ className: 'w-full' }}
                                caret
                            />
                        </FormField>

                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField label={t('fieldStartDate')} error={err('startDate')} required>
                                <DatePicker
                                    id="agri-event-start-date-input"
                                    value={state.startDate}
                                    onChange={(d) => set('startDate', d)}
                                    placeholder={t('datePlaceholder')}
                                />
                            </FormField>
                            <FormField label={t('fieldStartTime')} hint={t('fieldTimeHint')} error={err('startTime')}>
                                <Input
                                    id="agri-event-start-time-input"
                                    inputMode="numeric"
                                    value={state.startTime}
                                    onChange={(e) => set('startTime', e.target.value)}
                                    placeholder={DEFAULT_START}
                                    autoComplete="off"
                                    maxLength={5}
                                />
                            </FormField>
                        </div>

                        <div className="grid grid-cols-1 gap-default sm:grid-cols-2">
                            <FormField
                                label={t('fieldEndDate')}
                                description={t('fieldEndDateHint')}
                                error={err('endDate')}
                            >
                                <DatePicker
                                    id="agri-event-end-date-input"
                                    value={state.endDate}
                                    onChange={(d) => set('endDate', d)}
                                    placeholder={t('datePlaceholder')}
                                    clearable
                                />
                            </FormField>
                            <FormField label={t('fieldEndTime')} hint={t('fieldTimeHint')} error={err('endTime')}>
                                <Input
                                    id="agri-event-end-time-input"
                                    inputMode="numeric"
                                    value={state.endTime}
                                    onChange={(e) => set('endTime', e.target.value)}
                                    placeholder={DEFAULT_END}
                                    autoComplete="off"
                                    maxLength={5}
                                />
                            </FormField>
                        </div>

                        <FormField label={t('fieldPlace')}>
                            <Input
                                id="agri-event-place-input"
                                value={state.place}
                                onChange={(e) => set('place', e.target.value)}
                                placeholder={t('fieldPlacePlaceholder')}
                                autoComplete="off"
                                maxLength={300}
                            />
                        </FormField>

                        <FormField label={t('fieldUrl')} description={t('fieldUrlHint')} error={err('url')}>
                            <Input
                                id="agri-event-url-input"
                                inputMode="url"
                                value={state.url}
                                onChange={(e) => set('url', e.target.value)}
                                placeholder="https://"
                                autoComplete="off"
                            />
                        </FormField>

                        <FormField label={t('fieldDescription')}>
                            <Textarea
                                id="agri-event-description-input"
                                rows={3}
                                value={state.description}
                                onChange={(e) => set('description', e.target.value)}
                                maxLength={4000}
                            />
                        </FormField>
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button
                        variant="secondary"
                        size="sm"
                        id="agri-event-cancel-btn"
                        onClick={() => {
                            if (!submitting) setOpen(false);
                        }}
                        disabled={submitting}
                    >
                        {t('cancel')}
                    </Button>
                    <Button type="submit" variant="primary" size="sm" id="agri-event-save-btn" loading={submitting}>
                        {event ? t('save') : t('create')}
                    </Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
