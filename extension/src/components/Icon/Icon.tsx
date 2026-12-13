import type { CSSProperties } from 'react';
import './Icon.scss';

export type MaterialSymbolName =
  | 'history'
  | 'edit_square'
  | 'more_horiz'
  | 'add'
  | 'remove'
  | 'format_size'
  | 'close'
  | 'tab'
  | 'tab_group'
  | 'check'
  | 'keyboard_arrow_down'
  | 'chevron_right'
  | 'arrow_upward'
  | 'stop'
  | 'refresh'
  | 'restart_alt'
  | 'link_off'
  | 'search'
  | 'search_off'
  | 'terminal'
  | 'photo_camera'
  | 'crop'
  | 'format_quote'
  | 'image'
  | 'description'
  | 'error'
  | 'progress_activity'
  | 'delete'
  | 'check_box'
  | 'check_box_outline_blank'
  | 'indeterminate_check_box'
  | 'forum'
  | 'call_split'
  | 'open_in_new'
  | 'warning'
  | 'check_circle'
  | 'volume_off'
  | 'volume_up'
  | 'arrow_back'
  | 'settings';

export interface IconProps {
  name: MaterialSymbolName;
  size?: number;
  filled?: boolean;
  weight?: 300 | 400 | 500 | 600;
  className?: string;
}

export function Icon({
  name,
  size = 16,
  filled = false,
  weight = 400,
  className,
}: IconProps) {
  const opsz = size >= 22 ? 24 : 20;
  const style: CSSProperties = {
    fontSize: `${size}px`,
    fontVariationSettings: `'FILL' ${filled ? 1 : 0}, 'wght' ${weight}, 'GRAD' 0, 'opsz' ${opsz}`,
  };

  return (
    <span
      className={`material-symbols-rounded ag-icon${className ? ` ${className}` : ''}`}
      style={style}
      aria-hidden="true"
    >
      {name}
    </span>
  );
}
