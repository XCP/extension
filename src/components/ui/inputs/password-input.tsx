import { Description, Field, Input, Label } from '@headlessui/react';
import { useState } from 'react';
import { FaEye, FaEyeSlash } from '@/components/icons';
import { Button } from '@/components/ui/button';

import { t } from '@/i18n';

interface PasswordInputProps {
  disabled?: boolean;
  name?: string;
  placeholder?: string;
  value?: string;
  innerRef?: React.RefObject<HTMLInputElement | null>;
  label?: string;
  required?: boolean;
  showHelpText?: boolean;
  helpText?: string;
  onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}

export function PasswordInput({
  disabled = false,
  name = "password",
  placeholder = t('inputs_password_input_enter_password'),
  value,
  innerRef,
  label,
  required = false,
  showHelpText = false,
  helpText,
  onChange,
  onKeyDown,
}: PasswordInputProps) {
  const [showPassword, setShowPassword] = useState(false);

  const handleTogglePassword = () => {
    setShowPassword((prev) => !prev);
  };

  return (
    <Field>
      {label && (
        <Label className="text-sm font-medium text-gray-700">
          {label} {required && <span className="text-red-500">*</span>}
        </Label>
      )}
      <div className="relative">
        <Input
          ref={innerRef}
          name={name}
          type={showPassword ? "text" : "password"}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          onChange={onChange} // Pass onChange handler
          onKeyDown={onKeyDown} // Pass onKeyDown handler
          className={`
            w-full p-2.5 border border-gray-300 rounded-md pr-10 bg-white outline-none
            ${label ? 'mt-1' : ''}
            ${disabled ? 'bg-gray-50 cursor-not-allowed' : ''}
            focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-500
          `}
        />
        <Button
          type="button"
          onClick={handleTogglePassword}
          variant="input"
          disabled={disabled}
          aria-label={showPassword ? t('inputs_password_input_hide_password') : t('inputs_password_input_show_password')}
          className={label ? "top-[calc(50%+0.125rem)]!" : ""}
        >
          {showPassword ? (
            <FaEyeSlash aria-hidden="true" />
          ) : (
            <FaEye aria-hidden="true" />
          )}
        </Button>
      </div>
      {showHelpText && helpText && (
        <Description className="mt-2 text-sm text-gray-500">
          {helpText}
        </Description>
      )}
    </Field>
  );
}
