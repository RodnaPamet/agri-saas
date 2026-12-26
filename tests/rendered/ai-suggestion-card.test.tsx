/**
 * Rendered tests for the AI suggestion surfaces. Locks the two
 * non-negotiable invariants: every AI card shows a CONFIDENCE badge
 * (icon + text, not colour-only) AND the "verify with an agronomist"
 * human-review disclaimer. Plus a jest-axe pass.
 */
import { render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import { AiSuggestionCard } from '@/components/ag/ai-suggestion-card';

const DISCLAIMER = /verify with an agronomist/i;

describe('AiSuggestionCard', () => {
    it('renders the confidence badge + the human-review disclaimer', () => {
        render(
            <AiSuggestionCard title="Test" confidence="high">
                <p>body</p>
            </AiSuggestionCard>,
        );
        expect(screen.getByText(/High confidence/i)).toBeInTheDocument();
        expect(screen.getByText(DISCLAIMER)).toBeInTheDocument();
    });

    it('always shows the disclaimer even without a confidence', () => {
        render(
            <AiSuggestionCard title="Test">
                <p>body</p>
            </AiSuggestionCard>,
        );
        expect(screen.getByText(DISCLAIMER)).toBeInTheDocument();
    });

    it('exposes the region as a labelled landmark (a11y)', async () => {
        const { container } = render(
            <AiSuggestionCard title="Explanation" confidence="medium">
                <p>body</p>
            </AiSuggestionCard>,
        );
        expect(screen.getByRole('region', { name: /AI suggestion/i })).toBeInTheDocument();
        expect(await axe(container)).toHaveNoViolations();
    });
});
