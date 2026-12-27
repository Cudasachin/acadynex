import React from 'react';
import { LoadingIcon } from '../../assets/Icons/Loading';
import clsx from 'clsx';

interface IActionButtonProps {
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  isLoading?: boolean;
  buttonType?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  children: React.ReactNode;
  custom?: string;
}

const ActionButton = ({
  onClick,
  isLoading = false,
  buttonType = 'submit',
  disabled = false,
  children,
  custom,
}: IActionButtonProps) => {
  return (
    <button
      type={buttonType}
      onClick={onClick}
      disabled={isLoading || disabled}
      className={clsx(
        'primary-button h-9 flex-1 sm:flex-none min-w-0 sm:w-36 px-3 flex items-center justify-center cursor-pointer text-sm font-semibold bg-Blue hover:bg-white border border-[#0047FF] rounded-[15px] text-white hover:text-Gray-950 transition-all duration-300 shadow-button-shadow focus-ring disabled:opacity-50 disabled:cursor-not-allowed',
        custom,
      )}
    >
      {isLoading ? (
        <LoadingIcon className="inline h-5 w-5 animate-spin text-white" fillColor="currentColor" />
      ) : (
        children
      )}
    </button>
  );
};

export default ActionButton;
