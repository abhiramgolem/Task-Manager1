import React, { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Ic } from '../../ui'
import { useDialog } from '../../lib/useDialog'
import { pushBackHandler } from '../../back'

// The attendance photo privacy notice, opened from the selfie camera as a pop-up
// over it. The HRMS page it used to link to (/privacy/attendance-photos) needs an
// HRMS sign-in and refuses to be framed (X-Frame-Options: DENY), so a phone left
// the app for a login screen. The text is the HRMS's own short notice
// (Befach-HRMS src/features/attendance/selfie/privacy-notice.tsx, A69): keep the
// two in step when the rules change.
//
// Portalled to <body>, outside the attendance sheet: the sheet's useDialog leaves
// Escape and Tab alone while a .modal-overlay that isn't inside it is open, so
// Escape closes only this. Android back closes it before the camera.
const UPDATED = '2 November 2026'

export default function PrivacyNotice({ onClose }: { onClose: () => void }) {
  const ref = useDialog<HTMLDivElement>(onClose)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => pushBackHandler(() => { closeRef.current(); return true }), [])

  return createPortal(
    <div className="modal-overlay att-notice-overlay" onClick={onClose}>
      <div className="att-notice" ref={ref} role="dialog" aria-modal="true" aria-labelledby="att-notice-title"
        onClick={(e) => e.stopPropagation()} data-testid="privacy-notice">
        <div className="att-head">
          <div id="att-notice-title" className="att-title">Attendance photo privacy notice</div>
          <button type="button" className="att-x" onClick={onClose} aria-label="Close privacy notice"><Ic name="close" size={18} /></button>
        </div>
        <div className="att-notice-body">
          <ul>
            <li><strong>What:</strong> one live photo at each check-in and check-out, saved with the server time, as proof you were at work. If your location cannot be verified, the photo is kept with that attempt for HR.</li>
            <li><strong>Matching:</strong> each photo is compared automatically with your profile photo on our own VoPeople server. Photos are not sent to any outside face-recognition service and carry no location data.</li>
            <li><strong>Who sees it:</strong> you and HR. Your manager sees your times, not your photos. Every view by someone else is logged.</li>
            <li><strong>No match?</strong> Your punch still counts. HR checks the photo and tells you if it decides it is not you.</li>
            <li><strong>Kept:</strong> with your attendance records, until HR sets a retention period.</li>
            <li><strong>Your rights:</strong> under India&apos;s Digital Personal Data Protection Act, 2023, ask HR to see or correct your data. Change your profile photo any time under Account.</li>
          </ul>
          <p className="att-fine">Last updated {UPDATED}.</p>
        </div>
      </div>
    </div>,
    document.body,
  )
}
