import type {ButtonHTMLAttributes} from 'react'
import {Volume, Volume1, Volume2, VolumeX, type LucideIcon} from 'lucide-react'

type IconProps = ButtonHTMLAttributes<HTMLButtonElement> & {icon: LucideIcon; label: string; tip?: string}

export function IconButton({icon: Icon, label, tip = label, type = 'button', ...props}: IconProps) {
  return <button type={type} {...props} aria-label={label} data-tip={tip}>
    <Icon aria-hidden="true" size={20} strokeWidth={1.8}/>
  </button>
}

export function soundIcon(value: number) {
  if (value === 0) return VolumeX
  if (value <= 0.25) return Volume
  return value <= 0.6 ? Volume1 : Volume2
}
