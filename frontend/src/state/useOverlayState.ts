import { useState } from 'react'
import type { Space } from '../types'
import type { DrawerMode } from '../components/warroom/WarRoomDrawer'
import type { ManageModalKind } from '../components/warroom/ManageModals'

/**
 * Overlay domain: which drawer/dialog/modal is open and what it is editing.
 * Grouped here so App holds one state domain instead of eight independent
 * useState pairs, and so the canvas only receives the fields it renders.
 */
export function useOverlayState() {
  const [composeNewTaskMode, setComposeNewTaskMode] = useState(false)
  const [drawerMode, setDrawerMode] = useState<DrawerMode>(null)
  const [selectedNodeCode, setSelectedNodeCode] = useState<string | null>(null)
  const [manageModal, setManageModal] = useState<ManageModalKind>(null)
  const [spaceDialogOpen, setSpaceDialogOpen] = useState(false)
  const [editingSpace, setEditingSpace] = useState<Space | null>(null)
  const [registerRepoOpen, setRegisterRepoOpen] = useState(false)
  const [portfolioOpen, setPortfolioOpen] = useState(false)

  return {
    composeNewTaskMode,
    setComposeNewTaskMode,
    drawerMode,
    setDrawerMode,
    selectedNodeCode,
    setSelectedNodeCode,
    manageModal,
    setManageModal,
    spaceDialogOpen,
    setSpaceDialogOpen,
    editingSpace,
    setEditingSpace,
    registerRepoOpen,
    setRegisterRepoOpen,
    portfolioOpen,
    setPortfolioOpen,
  }
}
