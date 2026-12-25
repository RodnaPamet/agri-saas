"use client";

/**
 * Epic 54 — canonical responsive Modal.
 *
 * The single source of truth for modal dialogs across Inflect. Page
 * authors compose this primitive for every create/edit/confirm flow;
 * do not build bespoke overlays with `fixed inset-0 bg-black/60`.
 *
 * Architecture:
 *   - Radix Dialog on desktop (focus trap, `inert`, Escape, portal).
 *   - Vaul Drawer on mobile (drag-to-dismiss, native feel).
 *   - One controlled `showModal` / `setShowModal` pair opens either.
 *   - Structured slots: `<Modal.Header>`, `<Modal.Body>`, `<Modal.Footer>`,
 *     `<Modal.Actions>`, `<Modal.Close>`. The body scrolls independently
 *     so long forms never trap the header/footer offscreen.
 *
 * Design-token alignment:
 *   - Every surface / text / border class is a semantic token; the Epic 51
 *     theme toggle flips the modal in lock-step with the rest of the app.
 *
 * Accessibility:
 *   - Always ships a `Dialog.Title` — either the `<Modal.Header title=…>`
 *     the consumer renders, or a visually-hidden fallback using the
 *     `title` prop. Radix refuses to mount without a title, so the
 *     fallback also prevents runtime warnings.
 *   - `description` is wired to `aria-describedby`.
 *   - Floating close button carries `aria-label="Close"` and focus-visible
 *     ring via the shared `focus-visible:ring-ring` token.
 *   - Escape, backdrop click, and drag-to-dismiss all route through the
 *     same `closeModal` path so `preventDefaultClose` works for unsaved-
 *     state guards regardless of surface.
 */

import { cn } from "@/lib/cn";
import { holdUnsaved } from "@/lib/unsaved/registry";
import { useTranslations } from "next-intl";
import * as Dialog from "@radix-ui/react-dialog";
import * as VisuallyHidden from "@radix-ui/react-visually-hidden";
import { cva, type VariantProps } from "class-variance-authority";
import { AlertTriangle, Info, X } from "lucide-react";
import { useRouter } from "next/navigation";
import {
    ComponentProps,
    Dispatch,
    FormEventHandler,
    isValidElement,
    ReactNode,
    SetStateAction,
    useEffect,
    useRef,
    useState,
    type HTMLAttributes,
} from "react";
import { Drawer } from "vaul";
import { Button } from "./button";
import { useKeyboardInset, useMediaQuery } from "./hooks";
import { OverlayDepthProvider } from "./overlay-depth";
import { ProgressiveBlur } from "./progressive-blur";
import { Tooltip } from "./tooltip";
import { Heading } from '@/components/ui/typography';

// ─── Size variants ──────────────────────────────────────────────────

const modalContentVariants = cva(
    [
        // Base layout: centred, full-width on small screens, capped height
        // with independent body scroll. Header/footer pinned via the slot
        // components below.
        "fixed inset-0 z-40 m-auto h-fit w-full",
        "flex max-h-[min(85svh,680px)] flex-col",
        // B3 — brand-tinted focal-glow texture + elegant border + glass-edge
        // highlight (the class provides bg, border, and shadow; see
        // globals.css `.surface-popup-texture`).
        "surface-popup-texture text-content-emphasis",
        "p-0 sm:rounded-lg",
        // Tier-2 "fly-in" entrance + snappy exit (see tailwind.config.js).
        // State-gated so Radix's Presence runs the exit animation on close
        // before unmounting — the panel pops in on open, shrinks away on
        // dismiss. prefers-reduced-motion flattens both to 1ms (tokens.css).
        "scrollbar-hide overflow-hidden",
        "data-[state=open]:animate-modal-fly-in data-[state=closed]:animate-modal-fly-out",
    ],
    {
        variants: {
            size: {
                // Confirm dialogs — tight, centred, quick to read.
                xs: "max-w-sm",
                // Small forms (1-3 fields).
                sm: "max-w-md",
                // Default CRUD forms.
                md: "max-w-lg",
                // Longer forms / side-by-side inputs.
                lg: "max-w-2xl",
                // Data-entry panels with lots of content.
                xl: "max-w-4xl",
                // Full-width on desktop (rare — use Sheet instead).
                full: "max-w-[calc(100vw-2rem)]",
            },
        },
        defaultVariants: {
            size: "md",
        },
    },
);

// ─── Responsive presentation helper (exported) ──────────────────────

export type ModalPresentation = "dialog" | "drawer";

/**
 * Resolve the presentation surface for a modal given the viewport and
 * caller preferences. Exported so advanced consumers (sheets, custom
 * overlays) can share the exact decision logic.
 */
export function resolveModalPresentation(opts: {
    isMobile: boolean;
    desktopOnly?: boolean;
}): ModalPresentation {
    if (opts.desktopOnly) return "dialog";
    return opts.isMobile ? "drawer" : "dialog";
}

// ─── Props ──────────────────────────────────────────────────────────

export interface ModalProps extends VariantProps<typeof modalContentVariants> {
    children: ReactNode;
    /** Additional class for the Dialog.Content / Drawer.Content surface. */
    className?: string;
    /** Controlled open state. Omit both to use the intercepting-route pattern. */
    showModal?: boolean;
    setShowModal?: Dispatch<SetStateAction<boolean>>;
    /** Fires before the close happens (both surfaces). */
    onClose?: () => void;
    /** Force dialog even on mobile (rare — drops drag-to-dismiss). */
    desktopOnly?: boolean;
    /** Ignore backdrop / Escape closes unless the user drags on mobile. */
    preventDefaultClose?: boolean;
    /**
     * When true, any dismiss (drag-down, backdrop, Escape) on an edited
     * form first asks "Discard changes?" instead of throwing the input
     * away. The explicit Cancel button should still close directly. Wire
     * this to your form's dirty state.
     *
     * It also answers "is anything unsaved?" (`@/lib/unsaved/registry`). Left
     * out, an open window with fields to fill in counts as unsaved, because
     * nobody has said otherwise. Pass `false` when its fields hold nothing to
     * lose: a search box, a typed confirmation.
     */
    isDirty?: boolean;
    drawerRootProps?: ComponentProps<typeof Drawer.Root>;
    // ── A11y ──
    /** Accessible name for the dialog. Required for screen readers. */
    title?: string;
    /** Longer description; becomes `aria-describedby` content. */
    description?: string;
    /** Render a floating close button on desktop. Default: true. */
    showCloseButton?: boolean;
}

// ─── Component ──────────────────────────────────────────────────────

/**
 * Does the modal's own content already supply a `Dialog.Title` (or
 * `Dialog.Description`)?
 *
 * ## The defect this removes
 *
 * `<Modal.Header title=…>` renders a `Dialog.Title`, and the fallback below
 * used to render ANOTHER unconditionally — so a modal with a header shipped
 * two. Radix gives every `Dialog.Title` under one dialog the SAME generated
 * id, the id `aria-labelledby` names, so the result was a duplicate id and a
 * title in the accessibility tree twice. Measured: 33 call sites passed a
 * title at both levels.
 *
 * Worse for the 18 sites that pass a title ONLY to `Modal.Header`: their
 * fallback rendered `t("dialogFallback")` — «Диалог» — so a hidden element
 * saying "Dialog" shared the id with the real heading, and which one wins is
 * the consumer's choice. The description was the same shape, except the
 * fallback's value is `description ?? ""`: an EMPTY element carrying the id
 * `aria-describedby` points at.
 *
 * ## Why a children scan and not a context flag
 *
 * `Modal` has to decide BEFORE it renders the fallback, and a flag a child
 * sets on mount is known only afterwards — which means either a frame with
 * both (the thing being fixed) or a `setState` in an effect, a rule this repo
 * already silences 157 times (#1730). The children are available
 * synchronously, so they answer the question at the right moment.
 *
 * ## What it deliberately does NOT see
 *
 * A header produced by a CHILD COMPONENT's render (`<MyOwnHeader/>` that
 * returns `Modal.Header` internally) is invisible here, because that output
 * does not exist until it renders. Such a site keeps today's behaviour — the
 * fallback stays, and so does its duplicate. That is the safe direction: this
 * can only ever REMOVE a title it has proven is already there, never leave a
 * dialog without one. Measured at the time of writing: 57 of 62 call sites
 * put `Modal.Header` directly inside `<Modal>`, and the rest reach it through
 * ordinary JSX children (`Modal.Form`, a `form`), which this walk descends.
 */
function contentSupplies(children: ReactNode, prop: "title" | "description"): boolean {
    let found = false;
    const visit = (node: ReactNode): void => {
        if (found || node == null || typeof node === "boolean") return;
        if (Array.isArray(node)) {
            node.forEach(visit);
            return;
        }
        if (!isValidElement(node)) return;
        const props = node.props as {
            title?: unknown;
            description?: unknown;
            children?: ReactNode;
        };
        if (node.type === Header) {
            const value = props[prop];
            // `null`, `undefined` and `""` all mean "no title supplied" —
            // `Header` renders its `Dialog.Title` on the same truthiness
            // test, so this must agree with it or the two disagree about
            // whether a title exists.
            if (value != null && value !== false && value !== "") {
                found = true;
                return;
            }
        }
        visit(props.children);
    };
    visit(children);
    return found;
}

/**
 * What makes a window a form: something in it to fill in. A field that cannot be
 * changed does not, nor a file button alone, nor a lone switch.
 */
const FILLABLE = [
    "form",
    "textarea",
    "select",
    '[contenteditable="true"]',
    '[role="combobox"]',
    'input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([readonly])',
].join(",");

/**
 * Holds "something is unsaved" while the window around it is an open form.
 *
 * It looks at what is on the screen, not at the children, because most forms are
 * drawn by a component the children only name. And it keeps looking, because a
 * form can appear after loading and give way to a "sent" message.
 */
function HoldUnsaved({ open, isDirty }: { open: boolean; isDirty?: boolean }) {
    const marker = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        const content = marker.current?.parentElement;
        if (!open || isDirty === false || !content) return;
        if (isDirty) return holdUnsaved();

        let release: (() => void) | null = null;
        const look = () => {
            if (content.querySelector(FILLABLE)) {
                release ??= holdUnsaved();
            } else {
                release?.();
                release = null;
            }
        };
        look();
        const observer = new MutationObserver(look);
        observer.observe(content, { childList: true, subtree: true });
        return () => {
            observer.disconnect();
            release?.();
        };
    }, [open, isDirty]);
    return <span ref={marker} hidden />;
}

function ModalRoot({
    children,
    className,
    size,
    showModal,
    setShowModal,
    onClose,
    desktopOnly,
    preventDefaultClose,
    isDirty,
    drawerRootProps,
    title,
    description,
    showCloseButton = true,
}: ModalProps) {
    const t = useTranslations("ui.modal");
    const tc = useTranslations("common");
    const router = useRouter();
    const { isMobile } = useMediaQuery();
    const { inset: keyboardInset, height: viewportHeight } = useKeyboardInset();
    const [showDiscard, setShowDiscard] = useState(false);

    // The real close — fires onClose + drops the modal. Bypasses the dirty
    // guard (the "Discard" confirm + the explicit Cancel button use this).
    const performClose = () => {
        onClose?.();
        if (setShowModal) setShowModal(false);
        else router.back();
    };

    const closeModal = ({ dragged }: { dragged?: boolean } = {}) => {
        if (preventDefaultClose && !dragged) return;
        // A stray swipe / backdrop / Escape on an edited form asks first.
        if (isDirty) {
            setShowDiscard(true);
            return;
        }
        performClose();
    };

    const presentation = resolveModalPresentation({ isMobile, desktopOnly });
    const holdsUnsaved = (
        <HoldUnsaved open={setShowModal ? !!showModal : true} isDirty={isDirty} />
    );

    // Rendered as a sibling of the surface so it stacks above it when a
    // dismiss is attempted on a dirty form. Self-gated on `showDiscard`.
    const discardConfirm = isDirty ? (
        <Confirm
            showModal={showDiscard}
            setShowModal={setShowDiscard}
            tone="warning"
            title={t("discardChanges")}
            description={t("discardDescription")}
            confirmLabel={t("discard")}
            cancelLabel={t("keepEditing")}
            onConfirm={performClose}
        />
    ) : null;

    // Only the halves the content does not already supply. See
    // `contentSupplies` for what this fixes and what it cannot see.
    //
    // Both branches take the same condition, which is not an assumption:
    // `vaul` re-exports Radix's dialog primitives, so a `Dialog.Title`
    // rendered by `Modal.Header` registers with the DRAWER too. Measured —
    // in the drawer branch the header's `<h2>` and the fallback's carried the
    // same generated id, which can only happen if they share one dialog
    // context.
    const headerHasTitle = contentSupplies(children, "title");
    const headerHasDescription = contentSupplies(children, "description");
    const fallbackDialogTitle = (
        <VisuallyHidden.Root>
            {headerHasTitle ? null : (
                <Dialog.Title>{title ?? t("dialogFallback")}</Dialog.Title>
            )}
            {headerHasDescription ? null : (
                <Dialog.Description>{description ?? ""}</Dialog.Description>
            )}
        </VisuallyHidden.Root>
    );
    const fallbackDrawerTitle = (
        <VisuallyHidden.Root>
            {headerHasTitle ? null : (
                <Drawer.Title>{title ?? t("dialogFallback")}</Drawer.Title>
            )}
            {headerHasDescription ? null : (
                <Drawer.Description>{description ?? ""}</Drawer.Description>
            )}
        </VisuallyHidden.Root>
    );

    if (presentation === "drawer") {
        return (
            <>
            <Drawer.Root
                open={setShowModal ? showModal : true}
                onOpenChange={(open) => {
                    if (!open) closeModal({ dragged: true });
                }}
                {...drawerRootProps}
            >
                <Drawer.Portal>
                    <Drawer.Overlay
                        data-modal-overlay
                        className="fixed inset-0 z-50 bg-bg-overlay backdrop-blur"
                    />
                    <Drawer.Content
                        // Keyboard-aware: when the soft keyboard opens, lift
                        // the drawer onto its top edge (`bottom`) and cap its
                        // height to the visible viewport so the pinned footer
                        // (Save/Cancel) stays reachable and the header on-screen.
                        // maxHeight applies whenever the visual viewport is
                        // known — NOT only when a keyboard is open. The class
                        // fallback below is `svh`, but capping to the measured
                        // height is exact where the unit is an approximation.
                        // The lift (`bottom`) is keyboard-only.
                        style={
                            viewportHeight
                                ? {
                                      maxHeight: viewportHeight,
                                      ...(keyboardInset
                                          ? { bottom: keyboardInset }
                                          : {}),
                                  }
                                : undefined
                        }
                        onPointerDownOutside={(e) => {
                            if (
                                e.target instanceof Element &&
                                e.target.closest("[data-sonner-toast]")
                            ) {
                                e.preventDefault();
                            }
                        }}
                        className={cn(
                            "fixed bottom-0 left-0 right-0 z-50 flex flex-col",
                            // Mobile drawer shares the desktop modal's
                            // focal-glow texture (background + border +
                            // glass edge) for parity — replaces the flat
                            // bg-bg-default/border-border-subtle.
                            // `svh`, not `vh`. On iOS Safari `vh` is the LARGE viewport — it
                            // deliberately ignores the URL bar and toolbar — so `92vh`
                            // is 92% of an area taller than the one you can see, and the
                            // sheet's top goes off-screen behind the chrome. `svh` is the
                            // SMALL viewport: always visible, never overflows.
                            "surface-popup-texture max-h-[92svh] rounded-t-[10px] text-content-emphasis",
                            className,
                        )}
                    >
                        <DrawerHandle />
                        {fallbackDrawerTitle}
                        <div
                            data-modal-body-wrapper
                            className="flex flex-1 flex-col overflow-hidden rounded-t-[10px] bg-inherit"
                        >
                            {holdsUnsaved}
                            <OverlayDepthProvider>{children}</OverlayDepthProvider>
                        </div>
                    </Drawer.Content>
                </Drawer.Portal>
            </Drawer.Root>
            {discardConfirm}
            </>
        );
    }

    return (
        <>
        <Dialog.Root
            open={setShowModal ? showModal : true}
            onOpenChange={(open) => {
                if (!open) closeModal();
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay
                    id="modal-backdrop"
                    data-modal-overlay
                    className="data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out fixed inset-0 z-40 bg-bg-overlay backdrop-blur-md"
                />
                <Dialog.Content
                    onOpenAutoFocus={(e) => e.preventDefault()}
                    onCloseAutoFocus={(e) => e.preventDefault()}
                    onPointerDownOutside={(e) => {
                        if (
                            e.target instanceof Element &&
                            e.target.closest("[data-sonner-toast]")
                        ) {
                            e.preventDefault();
                        }
                    }}
                    className={cn(modalContentVariants({ size }), className)}
                >
                    {fallbackDialogTitle}
                    {holdsUnsaved}
                    <OverlayDepthProvider>{children}</OverlayDepthProvider>
                    {showCloseButton && !preventDefaultClose ? (
                        <Tooltip content={tc("close")} shortcut="Esc">
                            <Dialog.Close asChild>
                                <button
                                    type="button"
                                    aria-label={tc("close")}
                                    className="absolute right-3 top-3 rounded-md p-1.5 text-content-muted transition-colors hover:bg-bg-muted hover:text-content-emphasis focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    data-modal-close
                                >
                                    <X className="size-4" />
                                </button>
                            </Dialog.Close>
                        </Tooltip>
                    ) : null}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
        {discardConfirm}
        </>
    );
}

// ─── Structured slots ───────────────────────────────────────────────

function DrawerHandle() {
    return (
        <div className="sticky top-0 z-20 flex shrink-0 items-center justify-center rounded-t-[10px] bg-inherit">
            <div className="my-3 h-1 w-12 rounded-full bg-border-emphasis" />
        </div>
    );
}

/**
 * Pinned header. Rendering this with a `title` declares the Dialog.Title, and
 * `Modal` then does NOT render its hidden fallback — `contentSupplies` finds
 * this element in the children and stands down. Passing `title=` to `<Modal>`
 * as well is harmless and is what most call sites do; it is simply unused
 * while this header carries one. Long body content scrolls underneath and the
 * header stays visible.
 */
function Header({
    title,
    description,
    className,
    children,
    ...rest
}: // `HTMLAttributes` contributes its own `title?: string` (the HTML
// attribute), and intersecting it with `title?: ReactNode` collapses to
// `string & ReactNode` — so a header title could never be an element,
// despite being declared `ReactNode`. `title` is destructured out of
// `rest` and never reaches the div, so omitting it changes no runtime
// behaviour and every existing string caller stays valid.
Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
    title?: ReactNode;
    description?: ReactNode;
}) {
    return (
        <div
            data-modal-header
            className={cn(
                "flex shrink-0 flex-col gap-1 border-b border-border-subtle px-5 py-4",
                className,
            )}
            {...rest}
        >
            {title ? (
                <Dialog.Title asChild>
                    <Heading level={2}>
                        {title}
                    </Heading>
                </Dialog.Title>
            ) : null}
            {description ? (
                <Dialog.Description asChild>
                    <p className="text-sm text-content-muted">{description}</p>
                </Dialog.Description>
            ) : null}
            {children}
        </div>
    );
}

/**
 * Scrollable content area. The body takes the remaining height between
 * pinned header and footer so long forms scroll inside the modal without
 * the overlay itself scrolling.
 */
type ProgressiveBlurEdge = boolean | "top" | "bottom" | "both";

interface BodyProps extends HTMLAttributes<HTMLDivElement> {
    /**
     * Epic 64 — paint a `<ProgressiveBlur>` overlay at the body's
     * scroll edge so long content tapers off rather than abruptly
     * cutting at the footer. `true` shorthand = `"both"`.
     *
     * Off by default to keep every existing call site visually
     * unchanged. Opt in on long-form modals (linked-items lists,
     * scrollable forms) where the affordance materially helps.
     */
    progressiveBlur?: ProgressiveBlurEdge;
}

function Body({ className, progressiveBlur = false, children, ...rest }: BodyProps) {
    if (!progressiveBlur) {
        return (
            <div
                data-modal-body
                className={cn(
                    "scrollbar-thin flex-1 overflow-y-auto px-5 py-4 text-sm text-content-default",
                    className,
                )}
                {...rest}
            >
                {children}
            </div>
        );
    }
    const edge = progressiveBlur === true ? "both" : progressiveBlur;
    return (
        <div
            data-modal-body
            data-modal-body-progressive-blur={edge}
            className={cn(
                "scrollbar-thin relative flex-1 overflow-y-auto px-5 py-4 text-sm text-content-default",
                className,
            )}
            {...rest}
        >
            {children}
            <ProgressiveBlur side={edge} size="3rem" />
        </div>
    );
}

/**
 * Pinned footer — typically holds `<Modal.Actions>` or bespoke buttons.
 */
function Footer({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            data-modal-footer
            className={cn(
                "flex shrink-0 items-center justify-end gap-tight border-t border-border-subtle px-5 py-3",
                className,
            )}
            {...rest}
        />
    );
}

/**
 * Conventional "Cancel | Save" action row. Wraps children in a footer so
 * callers don't need to compose both.
 */
function Actions({
    className,
    children,
    align = "right",
    ...rest
}: HTMLAttributes<HTMLDivElement> & { align?: "left" | "right" | "between" }) {
    return (
        <Footer
            className={cn(
                align === "left" && "justify-start",
                align === "between" && "justify-between",
                className,
            )}
            {...rest}
        >
            {children}
        </Footer>
    );
}

/**
 * Convenience wrapper that renders a `<form>` inside the modal body so
 * the body practices scroll while form submission flows through a single
 * `onSubmit` handler. Pair with `<Modal.Actions>` for Cancel/Save.
 */
function Form({
    children,
    className,
    onSubmit,
    ...rest
}: Omit<HTMLAttributes<HTMLFormElement>, "onSubmit"> & {
    onSubmit?: FormEventHandler<HTMLFormElement>;
}) {
    return (
        <form
            noValidate
            onSubmit={onSubmit}
            data-modal-form
            className={cn("flex flex-1 flex-col overflow-hidden", className)}
            {...rest}
        >
            {children}
        </form>
    );
}

// ─── Confirm dialog sugar ───────────────────────────────────────────

export type ConfirmTone = "danger" | "warning" | "info";

export interface ConfirmModalProps {
    showModal: boolean;
    setShowModal: Dispatch<SetStateAction<boolean>>;
    /** Dialog heading (required). */
    title: string;
    /** Body copy describing consequences. */
    description?: ReactNode;
    /** Tone drives icon + primary button color. Default: `"warning"`. */
    tone?: ConfirmTone;
    /** Primary action label. Default: "Confirm". */
    confirmLabel?: string;
    /** Secondary action label. Default: "Cancel". */
    cancelLabel?: string;
    /**
     * Called when the user clicks the primary action. If it returns a
     * Promise, the button shows a pending state until it settles and
     * closes the modal on success.
     */
    onConfirm: () => void | Promise<unknown>;
    /** Called when the user cancels or dismisses. Always fires on close. */
    onCancel?: () => void;
    /**
     * Put the focus on the secondary action as the dialog opens. Without it the
     * focus stays on what was pressed, behind the dialog.
     */
    focusCancel?: boolean;
}

const toneIcon: Record<ConfirmTone, React.JSX.Element> = {
    danger: (
        <AlertTriangle className="size-5 text-content-error" aria-hidden="true" />
    ),
    warning: (
        <AlertTriangle className="size-5 text-content-warning" aria-hidden="true" />
    ),
    info: <Info className="size-5 text-content-info" aria-hidden="true" />,
};

const tonePrimaryVariant: Record<ConfirmTone, "destructive" | "primary"> = {
    danger: "destructive",
    warning: "primary",
    info: "primary",
};

/**
 * Prebuilt confirmation dialog. Use for destructive ops (delete, offboard,
 * revoke), irreversible transitions (close audit cycle), or any action
 * that needs a "are you sure?" gate.
 */
function Confirm({
    showModal,
    setShowModal,
    title,
    description,
    tone = "warning",
    confirmLabel,
    cancelLabel,
    onConfirm,
    onCancel,
    focusCancel,
}: ConfirmModalProps) {
    const t = useTranslations("ui.modal");
    const tc = useTranslations("common");
    const handleConfirm = async () => {
        const result = onConfirm();
        if (result instanceof Promise) {
            try {
                await result;
            } catch {
                return; // keep open so the caller can surface an error
            }
        }
        setShowModal(false);
    };

    const handleCancel = () => {
        onCancel?.();
        setShowModal(false);
    };

    return (
        <ModalRoot
            showModal={showModal}
            setShowModal={setShowModal}
            size="xs"
            title={title}
            description={typeof description === "string" ? description : undefined}
            onClose={onCancel}
            showCloseButton={false}
            // A question, never a form, whatever its description holds.
            isDirty={false}
        >
            <Header>
                <div className="flex items-start gap-compact">
                    <span className="mt-0.5 shrink-0">{toneIcon[tone]}</span>
                    <div className="flex min-w-0 flex-col gap-1">
                        <Dialog.Title asChild>
                            <Heading level={2}>
                                {title}
                            </Heading>
                        </Dialog.Title>
                        {description ? (
                            <Dialog.Description asChild>
                                <p className="text-sm text-content-muted">
                                    {description}
                                </p>
                            </Dialog.Description>
                        ) : null}
                    </div>
                </div>
            </Header>
            <Actions>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-modal-cancel
                    autoFocus={focusCancel}
                    onClick={handleCancel}
                >
                    {cancelLabel ?? tc("cancel")}
                </Button>
                <Button
                    type="button"
                    variant={tonePrimaryVariant[tone]}
                    size="sm"
                    data-modal-confirm
                    onClick={handleConfirm}
                >
                    {confirmLabel ?? t("confirm")}
                </Button>
            </Actions>
        </ModalRoot>
    );
}

// ─── Composite export ───────────────────────────────────────────────

export const Modal = Object.assign(ModalRoot, {
    Header,
    Body,
    Footer,
    Actions,
    Form,
    Confirm,
    Close: Dialog.Close,
});
