import { Laptop, Monitor, Smartphone, Tablet } from 'lucide-react';
import { useState } from 'react';
import type { DeviceType } from '../../shared/protocol';
import avatarDesktop from '../../assets/images/avatar_desktop_pc_1798656892487.jpg';
import avatarLaptop from '../../assets/images/avatar_laptop_device_1798656892469.jpg';
import avatarPhone from '../../assets/images/avatar_phone_device_1798656892458.jpg';

const DEVICE_AVATAR_MAP: Record<DeviceType, string> = {
  desktop: avatarDesktop,
  laptop: avatarLaptop,
  phone: avatarPhone,
  tablet: avatarLaptop,
};

interface DeviceAvatarProps {
  type: DeviceType;
  name: string;
  size?: 'sm' | 'md' | 'lg';
}

const SIZE_CLASSES = {
  sm: 'h-10 w-10',
  md: 'h-14 w-14',
  lg: 'h-20 w-20',
};

function FallbackIcon({ type }: { type: DeviceType }) {
  const className = 'h-1/2 w-1/2 text-ink';
  switch (type) {
    case 'desktop':
      return <Monitor className={className} strokeWidth={1.5} aria-hidden="true" />;
    case 'phone':
      return <Smartphone className={className} strokeWidth={1.5} aria-hidden="true" />;
    case 'tablet':
      return <Tablet className={className} strokeWidth={1.5} aria-hidden="true" />;
    default:
      return <Laptop className={className} strokeWidth={1.5} aria-hidden="true" />;
  }
}

export function DeviceAvatar({ type, name, size = 'md' }: DeviceAvatarProps) {
  const [failed, setFailed] = useState(false);
  const src = DEVICE_AVATAR_MAP[type];

  return (
    <div
      className={`${SIZE_CLASSES[size]} shrink-0 overflow-hidden rounded-full bg-surface-dim flex items-center justify-center`}
    >
      {!failed ? (
        <img
          src={src}
          alt={`${name} (${type})`}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <FallbackIcon type={type} />
      )}
    </div>
  );
}
