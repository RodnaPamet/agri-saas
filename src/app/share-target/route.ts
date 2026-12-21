import { NextResponse, type NextRequest } from 'next/server';

/**
 * `/share-target` — the manifest's `share_target.action` (P11.5, #1202).
 *
 * In the normal case this file never runs: an installed PWA has a controlling
 * service worker, and `public/sw.js` answers the POST on the device, stashing
 * the photo and redirecting to `/share`. This is the fallback for a share that
 * reaches the network anyway — a worker that was evicted, or a browser that
 * delivered the share before the worker took control.
 *
 * It deliberately does NOT read the body. Accepting the bytes here would make
 * this a second upload path that no scanner guards, beside the existing routes
 * the landing page hands a photo to. So the photo is lost on this path, and
 * the landing page says so (`state=lost`) rather than pretending nothing was
 * shared. GET exists for the sign-in round trip: an unauthenticated POST is
 * sent to `/login?next=/share-target`, which comes back here as a GET.
 */
export async function POST(req: NextRequest) {
    return NextResponse.redirect(new URL('/share?state=lost', req.nextUrl.origin), 303);
}

export async function GET(req: NextRequest) {
    return NextResponse.redirect(new URL('/share', req.nextUrl.origin), 303);
}
