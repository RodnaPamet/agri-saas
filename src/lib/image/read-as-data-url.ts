/**
 * A chosen or just-taken photo as a `data:` address, for its preview.
 *
 * Not `URL.createObjectURL`: the content security policy (`img-src` in
 * `@/lib/security/csp`) allows no `blob:` picture, so such a preview is a
 * broken image in the real app and looks fine in every jsdom test.
 * `tests/guards/photo-previews-pass-the-csp.test.ts` holds that.
 */
export function readAsDataUrl(file: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}
