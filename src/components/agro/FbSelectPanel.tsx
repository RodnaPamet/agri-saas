'use client';

/**
 * The ФБ select mode's panel on the web map (#3630; owner, 2026-12-19: «the
 * СЕУ download set of files needs to be able to be drawn for any set of
 * fields selected on the map»): how many are picked, a search that adds one
 * — a ФБ number, a parcel of the farm by name or number, or a cadastral
 * number (the ФБ under it) — and «Изтегли за СЕУ»: the preview, then the zip
 * (`POST /agro/exports/seu/blocks`, the selection in the body).
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { MultiPolygon, Polygon } from 'geojson';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useDownloadFanfare } from '@/components/ui/hooks';
import { Heading } from '@/components/ui/typography';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';
import type { FbBlock } from '@/components/ui/map/OrthoLayers';
import { bboxOf, contains, middleOf } from './fb-geometry';

/** The server's cap (#3629). */
export const FB_SELECTION_MAX = 200;

interface Preview {
    parcels: number;
    records: number;
    rejected: Array<{ parcelId: string; name: string; reason: 'invalid-geometry' | 'too-many-points'; detail: string | null }>;
}

interface Hit {
    key: string;
    label: string;
    /** A ФБ found by its number, or the outline to find the ФБ under. */
    block?: FbBlock;
    outline?: Polygon | MultiPolygon;
}

export interface FbSelectPanelProps {
    selection: readonly FbBlock[];
    /** The farm's parcels, for a search by name or number. */
    parcels: ReadonlyArray<{ id: string; name: string; nickname?: string | null; geometry: Polygon | MultiPolygon | null }>;
    buildUrl: (path: string) => string;
    onAdd: (block: FbBlock) => void;
    onClear: () => void;
    onDone: () => void;
}

export function FbSelectPanel({ selection, parcels, buildUrl, onAdd, onClear, onDone }: FbSelectPanelProps) {
    const t = useTranslations('ag.fbSelect');
    // The first download of the day plays the fanfare.
    const fanfare = useDownloadFanfare();
    const [query, setQuery] = useState('');
    const [hits, setHits] = useState<Hit[] | null>(null);
    const [message, setMessage] = useState<string | null>(null);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [busy, setBusy] = useState(false);

    const body = () => JSON.stringify({ blocks: selection.map((b) => ({ id: b.id, geometry: b.geometry })) });

    async function search(e: React.FormEvent) {
        e.preventDefault();
        const q = query.trim();
        setMessage(null);
        if (!q) return setHits(null);
        try {
            if (/^\d{5}-\d/.test(q)) {
                const r = await fetch(buildUrl(`/ortho/blocks/search?q=${encodeURIComponent(q)}`));
                const fc = (await r.json()) as { features?: Array<{ geometry: Polygon | MultiPolygon; properties: { id: string } }> };
                return setHits((fc.features ?? []).map((f) => ({ key: `fb:${f.properties.id}`, label: f.properties.id, block: { id: f.properties.id, geometry: f.geometry } })));
            }
            if (/^\d{5}\.\d/.test(q)) {
                const r = await fetch(buildUrl(`/cadastre/parcels/search?q=${encodeURIComponent(q)}`));
                const res = (await r.json()) as { features?: Array<{ geometry: Polygon | MultiPolygon; properties: { upi?: string; identifier?: string } }> };
                return setHits((res.features ?? []).map((f, i) => {
                    const label = f.properties.identifier ?? f.properties.upi ?? q;
                    return { key: `ki:${label}:${i}`, label, outline: f.geometry };
                }));
            }
            const needle = q.toLowerCase();
            setHits(parcels
                .filter((p) => p.geometry && (p.name.toLowerCase().includes(needle) || (p.nickname ?? '').toLowerCase().includes(needle)))
                .slice(0, 20)
                .map((p) => ({ key: `p:${p.id}`, label: p.nickname ? `${p.nickname} (${p.name})` : p.name, outline: p.geometry! })));
        } catch {
            setMessage(t('searchFailed'));
        }
    }

    /** A parcel or a cadastral number: the ФБ under its middle, asked for that small area. */
    async function pick(hit: Hit) {
        setMessage(null);
        if (hit.block) return onAdd(hit.block);
        if (!hit.outline) return;
        const [w, s, e, n] = bboxOf(hit.outline);
        const middle = middleOf(hit.outline);
        try {
            const r = await fetch(buildUrl(`/ortho/blocks?bbox=${encodeURIComponent(`${w},${s},${e},${n}`)}`));
            const fc = (await r.json()) as { features?: Array<{ geometry: Polygon | MultiPolygon; properties: { id: string } }> };
            const under = (fc.features ?? []).find((f) => contains(f.geometry, middle));
            if (under) onAdd({ id: under.properties.id, geometry: under.geometry });
            else setMessage(t('blockUnderMissing'));
        } catch {
            setMessage(t('searchFailed'));
        }
    }

    async function showPreview() {
        setBusy(true);
        setMessage(null);
        try {
            const r = await fetch(buildUrl('/agro/exports/seu/blocks/preview'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(),
            });
            if (!r.ok) throw new Error(String(r.status));
            setPreview((await r.json()) as Preview);
        } catch {
            setMessage(t('exportFailed'));
        } finally {
            setBusy(false);
        }
    }

    async function download() {
        setBusy(true);
        setMessage(null);
        try {
            const r = await fetch(buildUrl('/agro/exports/seu/blocks'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(),
            });
            if (!r.ok) throw new Error(String(r.status));
            const blob = await r.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = parseContentDispositionFilename(r.headers.get('Content-Disposition')) ?? 'agrent-seu-fb.zip';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            fanfare();
        } catch {
            setMessage(t('exportFailed'));
        } finally {
            setBusy(false);
        }
    }

    const exported = preview ? preview.parcels - preview.rejected.length : 0;
    return (
        <section id="fb-select" aria-labelledby="fb-select-title" className="space-y-default rounded-md border border-border-default p-3 text-sm">
            <Heading level={3} id="fb-select-title" className="text-sm">
                {t('count', { count: selection.length })}
            </Heading>
            <p className="text-content-muted">
                {selection.length >= FB_SELECTION_MAX ? t('full') : t('hint')}
            </p>
            <form onSubmit={search} className="flex gap-tight" role="search">
                <Input
                    id="fb-select-search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('searchPlaceholder')}
                    aria-label={t('searchLabel')}
                />
                <Button type="submit" variant="secondary" size="sm">{t('searchButton')}</Button>
            </form>
            {hits && (
                hits.length === 0 ? <p className="text-content-muted">{t('searchEmpty')}</p> : (
                    <ul className="space-y-tight" aria-label={t('hitsLabel')}>
                        {hits.map((h) => (
                            <li key={h.key}>
                                <Button variant="ghost" size="sm" onClick={() => void pick(h)}>{t('addHit', { label: h.label })}</Button>
                            </li>
                        ))}
                    </ul>
                )
            )}
            {message && <p role="status" className="text-content-warning">{message}</p>}
            {preview && (
                <div className="space-y-tight" role="status">
                    <p>{t('summary', { exported, total: preview.parcels })}</p>
                    {preview.rejected.map((r) => (
                        <p key={r.parcelId} className="text-content-warning">
                            {r.reason === 'invalid-geometry' ? t('rejectedInvalid', { name: r.name }) : t('rejectedPoints', { name: r.name, points: r.detail ?? '' })}
                        </p>
                    ))}
                    <p className="text-content-muted">{t('note')}</p>
                </div>
            )}
            <div className="flex flex-wrap gap-tight">
                {/* One primary, two steps: the preview first, then the file. */}
                <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || selection.length === 0 || (preview !== null && exported === 0)}
                    onClick={() => void (preview ? download() : showPreview())}
                    id="fb-select-export"
                >
                    {preview ? t('download') : t('export')}
                </Button>
                <Button variant="secondary" size="sm" disabled={selection.length === 0} onClick={() => { setPreview(null); onClear(); }}>
                    {t('clear')}
                </Button>
                <Button variant="ghost" size="sm" onClick={onDone}>{t('done')}</Button>
            </div>
        </section>
    );
}
