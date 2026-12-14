import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiStatusType } from '@/core/api/status';
import { mockBrowserLocale, render } from '@/i18n/__tests__/helpers/locale';
import { ApiStatusBanner } from './api-status-banner';

interface MockStatus {
  status: ApiStatusType;
  statusCode?: number;
  message?: string;
  requiredVersion?: string;
  protocolStatus?: string;
  dismiss: ReturnType<typeof vi.fn>;
}

const status = vi.hoisted(() => ({
  value: {
    status: 'rate-limited' as ApiStatusType,
    statusCode: 429,
    message: 'API rate limited. Requests may be slow.',
    dismiss: vi.fn(),
  } as MockStatus,
}));
vi.mock('@/contexts/api-status-context', () => ({ useApiStatus: () => status.value }));

beforeEach(() => {
  status.value = {
    status: 'rate-limited',
    statusCode: 429,
    message: 'API rate limited. Requests may be slow.',
    dismiss: vi.fn(),
  };
});

afterEach(() => { cleanup(); mockBrowserLocale({ language: 'en', numberLocale: 'auto' }); });

describe('API status localization boundary', () => {
  it('translates a known HTTP status while retaining its code', () => {
    mockBrowserLocale({ language: 'ja' });
    status.value.message = 'API rate limited. Requests may be slow.';
    render(<ApiStatusBanner />);
    expect(screen.getByRole('alert')).toHaveTextContent('API のリクエスト上限に達しました。');
    expect(screen.getByRole('alert')).toHaveTextContent('(429)');
    expect(screen.getByRole('alert')).not.toHaveTextContent('Requests may be slow');
  });

  it('keeps unfamiliar diagnostic details intact beneath the translated status', () => {
    mockBrowserLocale({ language: 'zh-TW' });
    status.value.message = 'upstream quota scope: expensive-index';
    render(<ApiStatusBanner />);
    expect(screen.getByRole('alert')).toHaveTextContent('API 請求過於頻繁。');
    expect(screen.getByRole('alert')).toHaveTextContent('upstream quota scope: expensive-index');
  });

  it('renders a clear dismissible banner for protocol-upgrade status', () => {
    const dismiss = vi.fn();
    status.value = {
      status: 'protocol-upgrade',
      statusCode: 503,
      message: 'Counterparty node requires upgrade to v11.7.0.',
      requiredVersion: '11.7.0',
      protocolStatus: 'incompatible',
      dismiss,
    };

    render(<ApiStatusBanner />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Counterparty node requires upgrade to v11.7.0.');
    expect(alert).toHaveClass('bg-amber-600');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});
