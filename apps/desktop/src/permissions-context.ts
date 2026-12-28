import {createContext, useContext} from 'react'
import type {Permission, PermissionStates} from './contracts'

export type {Permission}
export const Permissions = createContext<{
  show: (kind: Permission) => void
  ask: (kind: Permission) => Promise<boolean>
  states?: PermissionStates
  refresh: () => void
}>({
  show: () => {},
  ask: async () => true,
  refresh: () => {},
})
export const usePermissions = () => useContext(Permissions)
