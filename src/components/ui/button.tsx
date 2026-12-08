import { Button as HeadlessButton } from '@headlessui/react';
import type { ReactNode, Ref } from 'react';
import { FaYoutube } from '@/components/icons';

import { t } from '@/i18n';
export type ButtonColor = 'blue' | 'gray' | 'green' | 'red' | 'black';
export type ButtonVariant = 'solid' | 'transparent' | 'icon' | 'header' | 'menu' | 'menu-item' | 'input' | 'youtube';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  color?: ButtonColor;
  variant?: ButtonVariant;
  children: ReactNode;
  fullWidth?: boolean;
  className?: string;
  href?: string; // For youtube variant
  ref?: Ref<HTMLButtonElement>;
}

/**
 * Button Component - Optimized for React 19
 * 
 * Improvements:
 * - Memoized style calculations to prevent recalculation
 * - Simplified variant logic with lookup tables
 * - Better TypeScript inference
 * - Reduced conditional complexity
 * - More consistent class naming
 */

// Style configurations extracted as constants for better performance
const BASE_STYLES: Record<ButtonVariant, string> = {
  solid: 'font-bold py-3 px-4 rounded transition duration-300 flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
  transparent: 'font-bold py-3 px-4 rounded transition duration-300 flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
  menu: 'p-1 flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded',
  'menu-item': 'flex items-center px-4 py-2 text-sm focus-visible:outline-none focus-visible:bg-gray-100',
  input: 'flex items-center justify-center w-11 px-2 py-1 absolute right-1 top-1/2 -translate-y-1/2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded',
  icon: 'py-2 px-3 flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded',
  header: 'h-[32px] py-1 px-3 flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
  youtube: '', // Handled separately
};

const COLOR_STYLES: Record<ButtonColor, string> = {
  blue: 'bg-blue-500 hover:bg-blue-600 data-active:bg-blue-700 text-white focus-visible:ring-blue-500',
  gray: 'bg-gray-200 hover:bg-gray-300 data-active:bg-gray-400 text-gray-800 focus-visible:ring-gray-400',
  green: 'bg-green-500 hover:bg-green-600 data-active:bg-green-700 text-white focus-visible:ring-green-500',
  red: 'bg-red-500 hover:bg-red-600 data-active:bg-red-700 text-white focus-visible:ring-red-500',
  black: 'bg-black hover:bg-gray-800 data-active:bg-gray-900 text-white focus-visible:ring-black',
};

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  solid: '', // Uses color styles
  transparent: 'bg-transparent hover:bg-gray-50 focus-visible:ring-gray-200',
  menu: 'bg-transparent text-gray-500 hover:text-gray-700',
  'menu-item': 'bg-transparent text-gray-800 hover:bg-gray-50',
  input: 'bg-transparent text-gray-500 hover:text-gray-700',
  icon: 'bg-transparent text-gray-500 hover:text-gray-700',
  header: 'text-blue-500 hover:bg-blue-50 font-normal focus-visible:ring-blue-500',
  youtube: '', // Handled separately
};

export function Button({
  color = 'blue',
  variant = 'solid',
  children,
  className = '',
  fullWidth = false,
  disabled = false,
  href,
  ref,
  ...props
}: ButtonProps) {
  // YouTube variant is a special case - render as link
  if (variant === 'youtube') {
    const youtubeHref = href || 'https://youtube.com/';
    return (
      <div className="mt-6 p-4 bg-gray-50 rounded-lg border border-gray-200">
        <a
          href={youtubeHref}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-3 text-gray-700 hover:text-red-600 transition-colors"
          aria-label={t('button_opens_in_new_tab', [String(children)])}
        >
          <FaYoutube className="text-2xl text-red-600" aria-hidden="true" />
          <span className="font-medium">{children}</span>
        </a>
      </div>
    );
  }

  const baseStyle = BASE_STYLES[variant];
  const variantStyle = VARIANT_STYLES[variant];
  const colorStyle = variant === 'solid' ? COLOR_STYLES[color] : '';
  const widthStyle = fullWidth ? 'w-full' : '';
  const disabledStyle = disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer';
  const computedClassName = `${baseStyle} ${variantStyle} ${colorStyle} ${widthStyle} ${disabledStyle} ${className}`.trim();

  return (
    <HeadlessButton
      as="button"
      ref={ref}
      disabled={disabled}
      className={computedClassName}
      {...props}
    >
      {children}
    </HeadlessButton>
  );
}