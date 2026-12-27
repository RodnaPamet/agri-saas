/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';

import { CardHeader } from '@/components/ui/card-header';
import { Explained } from '@/components/ui/explained';
import { FieldGroup } from '@/components/ui/field-group';
import { FormField } from '@/components/ui/form-field';
import { FormSection } from '@/components/ui/form-section';
import { Input } from '@/components/ui/input';
import { TabSection } from '@/components/ui/TabSection';
import { PageHeader } from '@/components/layout/PageHeader';

describe('an explanation behind «ⓘ»', () => {
    it('is folded, opens on a press and stays until the next', () => {
        render(<Explained title="Рента">Как се смята.</Explained>);
        const button = screen.getByRole('button', { name: 'About Рента' });
        expect(screen.getByText('Как се смята.')).not.toBeVisible();
        expect(button).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(button);
        expect(screen.getByText('Как се смята.')).toBeVisible();
        expect(button).toHaveAttribute('aria-controls', screen.getByText('Как се смята.').id);
        fireEvent.click(button);
        expect(screen.getByText('Как се смята.')).not.toBeVisible();
    });

    it('names itself in words where no title stands beside it', () => {
        render(<Explained>Откъде е числото.</Explained>);
        expect(screen.getByRole('button', { name: 'Explanation' })).toHaveTextContent('Explanation');
    });

    it.each([
        ['PageHeader', <PageHeader key="p" title="Т" explains="Обяснение" />],
        ['CardHeader', <CardHeader key="c" title="Т" explains="Обяснение" />],
        ['FormSection', <FormSection key="s" title="Т" explains="Обяснение">{null}</FormSection>],
        ['FieldGroup', <FieldGroup key="g" title="Т" explains="Обяснение" />],
        ['TabSection', <TabSection key="t" title="Т" explains="Обяснение">{null}</TabSection>],
    ])('%s keeps its heading and folds `explains`', (_, ui) => {
        render(ui);
        // The button stands beside the heading, not in its name.
        expect(screen.getByRole('heading', { name: 'Т' })).toBeVisible();
        expect(screen.getByText('Обяснение')).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'About Т' }));
        expect(screen.getByText('Обяснение')).toBeVisible();
    });

    it('is still read out with the field it explains', () => {
        render(
            <FormField label="ЕИК" explains="От регистъра.">
                <Input />
            </FormField>,
        );
        const field = screen.getByRole('textbox', { name: 'ЕИК' });
        expect(field).toHaveAccessibleDescription('От регистъра.');
        expect(screen.getByText('От регистъра.')).not.toBeVisible();
        // Never submits the form it stands in.
        expect(screen.getByRole('button', { name: 'About ЕИК' })).toHaveAttribute('type', 'button');
    });
});
