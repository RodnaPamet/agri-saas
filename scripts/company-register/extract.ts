/**
 * Reads the Търговски регистър's open data and writes the small file the server
 * imports: number, name, legal form, status and date, companies only.
 *
 * The format, as the register's own export tool shows it
 * (github.com/governmentbg/brra-opendata): one XML file per publication day,
 * `Message/Header/MessageDetails` with `CreateDate` and `ID`, then
 * `Body/Deeds/Deed`, one element per company that had an entry that day. What is
 * needed stands in the attributes of `Deed` itself. Everything about people is
 * INSIDE it, and none of that is looked at.
 *
 * Each file is parsed as a stream. What stays in memory is one short record per
 * company, and for a company that may not be named its legal form alone.
 */
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';

import { SaxesParser } from 'saxes';

import { NAMEABLE_LEGAL_FORMS, type CompanyRecord } from '../../src/lib/company-register/format';

import { dayOf, oneSpace, writeCompanies, type WriteReport } from './write';

interface Deed {
    eik: string;
    name: string;
    legalForm: string;
    status: string;
}

/** `Deed` and `ns:Deed` are the same element, and the case of an attribute has varied. */
const local = (name: string): string => name.slice(name.indexOf(':') + 1).toLowerCase();

class HeaderRead extends Error {}

/** Parses one file; `onDeed` runs per company. Throws on anything but a register message. */
async function parse(
    path: string,
    { onDeed, headerOnly = false }: { onDeed?: (d: Deed) => void; headerOnly?: boolean },
): Promise<{ createdAt: Date; id: string }> {
    const parser = new SaxesParser();
    const open: string[] = [];
    const header: Record<string, string> = {};
    parser.on('opentag', (tag) => {
        const name = local(tag.name);
        if (open.length === 0 && name !== 'message') throw new Error('not a register message');
        open.push(name);
        if (name === 'deeds' && headerOnly) throw new HeaderRead();
        if (name !== 'deed' || !onDeed) return;
        const at: Record<string, string> = {};
        for (const [key, value] of Object.entries(tag.attributes)) at[local(key)] = String(value).trim();
        if (at.uic) {
            onDeed({
                eik: at.uic,
                // Copied, because a name cut out of a chunk keeps the whole
                // chunk of the file in memory.
                name: Buffer.from(oneSpace(at.companyname ?? '')).toString(),
                legalForm: at.legalform ?? '',
                status: at.deedstatus ?? '',
            });
        }
    });
    parser.on('text', (text) => {
        if (open[open.length - 2] === 'messagedetails') header[open[open.length - 1]] = text.trim();
    });
    parser.on('closetag', () => void open.pop());

    const file = createReadStream(path);
    const input = path.endsWith('.gz') ? file.pipe(createGunzip()) : file;
    file.on('error', (err) => input.destroy(err));
    const utf8 = new StringDecoder('utf8');
    try {
        for await (const chunk of input) parser.write(utf8.write(chunk as Buffer));
        parser.write(utf8.end()).close();
    } catch (err) {
        if (!(err instanceof HeaderRead)) throw err;
    } finally {
        file.destroy();
        input.destroy();
    }
    const createdAt = new Date(header.createdate ?? '');
    if (Number.isNaN(createdAt.getTime())) throw new Error('no CreateDate in the header');
    return { createdAt, id: header.id ?? '' };
}

export interface ExtractReport extends WriteReport {
    files: number;
    repeated: number;
    from: string;
    through: string;
    /** Files in the folder that are neither `.xml` nor `.xml.gz`. */
    ignored: string[];
    /** More than a week with no file, as [before, after]. */
    gaps: [string, string][];
}

/**
 * Replays every `.xml` and `.xml.gz` in `dir`, in the order the register made
 * them, and writes `out`. A file that cannot be read stops the run: skipping it
 * would quietly keep an old name.
 */
export async function extractCompanies(dir: string, out: string): Promise<ExtractReport> {
    const all = (await readdir(dir)).filter((n) => !n.startsWith('.')).sort();
    const names = all.filter((n) => /\.xml(\.gz)?$/i.test(n));
    const read = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
        try {
            return await fn();
        } catch (err) {
            // The parser's message can quote the text around a mistake.
            throw new Error(`${name} cannot be read as a register file (${err instanceof Error ? err.name : 'error'})`);
        }
    };

    const seen = new Set<string>();
    const files: { path: string; name: string; at: Date }[] = [];
    let repeated = 0;
    for (const name of names) {
        const path = join(dir, name);
        const { createdAt, id } = await read(name, () => parse(path, { headerOnly: true }));
        const key = `${id}|${createdAt.toISOString()}`;
        if (seen.has(key)) repeated += 1;
        else files.push({ path, name, at: createdAt });
        seen.add(key);
    }
    if (files.length === 0) throw new Error('there are no .xml or .xml.gz files in that folder');
    // By the header, never by the file's name: some names carry impossible dates.
    files.sort((a, b) => a.at.getTime() - b.at.getTime());

    const companies = new Map<string, CompanyRecord>();
    const gaps: [string, string][] = [];
    for (const [i, file] of files.entries()) {
        const asOf = dayOf(file.at);
        if (i > 0 && file.at.getTime() - files[i - 1].at.getTime() > 8 * 86_400_000) {
            gaps.push([dayOf(files[i - 1].at), asOf]);
        }
        await read(file.name, () => parse(file.path, {
            onDeed: (deed) => {
                const before = companies.get(deed.eik);
                const legalForm = deed.legalForm || before?.legalForm || '';
                // A new name counts only with its form beside it: under a form
                // from an older record it could be anybody's.
                const name = deed.legalForm || deed.name === before?.name ? deed.name || before?.name : !deed.name && before?.name;
                companies.set(deed.eik, {
                    eik: deed.eik,
                    legalForm,
                    name: (NAMEABLE_LEGAL_FORMS.has(legalForm) && name) || '',
                    status: deed.status || before?.status || null,
                    asOf,
                });
            },
        }));
    }

    const through = dayOf(files[files.length - 1].at);
    return {
        files: files.length, repeated, from: dayOf(files[0].at), through,
        ignored: all.filter((n) => !names.includes(n)), gaps,
        ...await writeCompanies(out, { through, files: files.length }, companies.values()),
    };
}
