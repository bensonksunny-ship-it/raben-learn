import { lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate, Outlet } from 'react-router-dom'
import AppShell from './components/AppShell'
import { RequireCapability } from './components/RequireCapability'
import { Login } from './pages/Login'
import { HomeRedirect } from './pages/HomeRedirect'
import AdminDashboard from './pages/admin/AdminDashboard'
import { ManagerDashboard } from './pages/admin/ManagerDashboard'
import ProfilePage from './pages/ProfilePage'
import ExamPage from './pages/ExamPage'
import { SyllabusPage } from './pages/admin/SyllabusPage'
import { ReportsPage } from './pages/admin/ReportsPage'
import { MentorDashboard } from './pages/mentor/MentorDashboard'
import { MentorStudentProgress } from './pages/mentor/MentorStudentProgress'
import { StudentDashboard } from './pages/student/StudentDashboard'
import { StudentDailyPlanner } from './pages/student/StudentDailyPlanner'
import { StudentHistory } from './pages/student/StudentHistory'
import { ConsultantDashboard } from './pages/consultant/ConsultantDashboard'
import { FounderDashboard } from './pages/founder/FounderDashboard'

/** Lazy-loaded so admin callable code lives in its own chunk (avoids stale main-bundle caches). */
const UserManagement = lazy(() =>
  import('./pages/admin/UserManagement').then((m) => ({ default: m.UserManagement })),
)
const ExamListPage = lazy(() =>
  import('./pages/ExamListPage').then((m) => ({ default: m.ExamListPage })),
)
const ExamSchedulePage = lazy(() =>
  import('./pages/ExamSchedulePage').then((m) => ({ default: m.ExamSchedulePage })),
)
const StudentApplicationPage = lazy(() =>
  import('./pages/student/StudentApplicationPage').then((m) => ({ default: m.StudentApplicationPage })),
)
const StudentsPage = lazy(() =>
  import('./pages/admin/StudentsPage').then((m) => ({ default: m.StudentsPage })),
)
const SchedulePage = lazy(() =>
  import('./pages/admin/SchedulePage').then((m) => ({ default: m.SchedulePage })),
)
const StudentPreviewPage = lazy(() =>
  import('./pages/admin/StudentPreviewPage').then((m) => ({ default: m.StudentPreviewPage })),
)
const ConsultantPreviewPage = lazy(() =>
  import('./pages/admin/ConsultantPreviewPage').then((m) => ({ default: m.ConsultantPreviewPage })),
)
const ScanPage = lazy(() => import('./pages/ScanPage'))
const PublicApplyPage = lazy(() => import('./pages/PublicApplyPage'))
const LiveClassKioskPage = lazy(() =>
  import('./pages/LiveClassKioskPage').then((m) => ({ default: m.LiveClassKioskPage })),
)
const ExamPrintView = lazy(() => import('./pages/admin/ExamPrintView'))
const LessonNotesPrintView = lazy(() => import('./pages/admin/LessonNotesPrintView'))
const LessonNotesSubjectPrintView = lazy(() => import('./pages/admin/LessonNotesSubjectPrintView'))
const ExamInstructions = lazy(() => import('./pages/exam/ExamInstructions'))
const ExamRunner = lazy(() => import('./pages/exam/ExamRunner'))
const ExamResults = lazy(() => import('./pages/exam/ExamResults'))

function AdminRouteFallback() {
  return (
    <div style={{ padding: '2rem' }}>
      <p className="muted">Loading…</p>
    </div>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        {/* Public-ish, outside <AppShell> on purpose — this is where an ID-card QR
            scan lands, and that can't wait on nav chrome or a role-gated dashboard.
            Still requires being signed in (ScanPage handles that itself, with its
            own "please sign in" state) — see firestore.rules' `attendance` match
            for how a scan is authorized without needing a staff role. */}
        <Route
          path="/scan/:studentId/:qrToken"
          element={<Suspense fallback={<AdminRouteFallback />}><ScanPage /></Suspense>}
        />
        {/* No login, no AppShell, no role check — opened from its own secret link
            (generated on the Schedule page), meant for a classroom TV/projector.
            `LiveClassKioskPage` resolves `:token` itself against the
            `resolveLiveClassKiosk` Cloud Function and signs into an isolated
            secondary Firebase app, so it never disturbs a staff member's own
            session if opened in the same browser. */}
        <Route
          path="/live-class/:token"
          element={<Suspense fallback={<AdminRouteFallback />}><LiveClassKioskPage /></Suspense>}
        />
        {/* No login, no AppShell — a parent fills this in on their own phone from a
            link staff send them. `PublicApplyPage` resolves `:token` itself against
            the `resolveApplicationLink` Cloud Function and signs into an isolated
            secondary Firebase app, same reasoning as the Live Class link above. */}
        <Route
          path="/apply/:token"
          element={<Suspense fallback={<AdminRouteFallback />}><PublicApplyPage /></Suspense>}
        />
        <Route path="/" element={<AppShell />}>
          <Route index element={<HomeRedirect />} />
          <Route
            path="manager"
            element={
              <RequireCapability cap="managerArea">
                <ManagerDashboard />
              </RequireCapability>
            }
          />
          <Route
            path="users"
            element={
              <RequireCapability cap="manageUsers">
                <Suspense fallback={<AdminRouteFallback />}>
                  <UserManagement />
                </Suspense>
              </RequireCapability>
            }
          />
          <Route
            path="students"
            element={
              <RequireCapability cap="manageStudents">
                <Suspense fallback={<AdminRouteFallback />}>
                  <StudentsPage />
                </Suspense>
              </RequireCapability>
            }
          />
          <Route
            path="schedule"
            element={
              <RequireCapability cap="manageTimetable">
                <Suspense fallback={<AdminRouteFallback />}>
                  <SchedulePage />
                </Suspense>
              </RequireCapability>
            }
          />
          <Route
            path="manager/student-preview"
            element={
              <RequireCapability cap="managerArea">
                <Suspense fallback={<AdminRouteFallback />}>
                  <StudentPreviewPage />
                </Suspense>
              </RequireCapability>
            }
          />
          <Route
            path="manager/consultant-preview"
            element={
              <RequireCapability cap="managerArea">
                <Suspense fallback={<AdminRouteFallback />}>
                  <ConsultantPreviewPage />
                </Suspense>
              </RequireCapability>
            }
          />
          {/* Academic Consultant's whole area — a small dashboard (stats + a way
              into Syllabus), then Syllabus itself. Admin/mentor already reach the
              same <SyllabusPage> through their own /admin/syllabus,
              /mentor/syllabus routes below, gated on adminArea/mentorArea instead. */}
          <Route
            path="consultant"
            element={
              <RequireCapability cap="syllabusArea">
                <ConsultantDashboard />
              </RequireCapability>
            }
          />
          {/* Founder Overview — read-only, whole-school numbers. Founder's only
              page; admin reaches it too (rbac.ts grants both `founderArea`). */}
          <Route
            path="founder"
            element={
              <RequireCapability cap="founderArea">
                <FounderDashboard />
              </RequireCapability>
            }
          />
          <Route
            path="syllabus"
            element={
              <RequireCapability cap="syllabusArea">
                <SyllabusPage />
              </RequireCapability>
            }
          />
          {/* Consultant's own exam-print route — admin/mentor use their own
              /admin/exam-print, /mentor/exam-print below (gated on adminArea/
              mentorArea), which a consultant can't reach. */}
          <Route
            path="exam-print/:courseId/:examId"
            element={
              <RequireCapability cap="syllabusArea">
                <Suspense fallback={<AdminRouteFallback />}><ExamPrintView /></Suspense>
              </RequireCapability>
            }
          />
          {/* Lesson notes' "Print / Download" link, opened in a new tab from the
              Notes modal — reachable by admin/mentor/consultant/manager, none of
              which share one single capability, so this isn't RequireCapability-
              gated; the real access boundary is the topic_notes Firestore rule
              (any signed-in user can read), same tradeoff the exam rules make. */}
          <Route
            path="lesson-notes-print/:topicId"
            element={<Suspense fallback={<AdminRouteFallback />}><LessonNotesPrintView /></Suspense>}
          />
          {/* Consolidated "Download Full Subject PDF" — same reachability/access
              tradeoff as the single-topic route above. */}
          <Route
            path="lesson-notes-print/subject/:courseId"
            element={<Suspense fallback={<AdminRouteFallback />}><LessonNotesSubjectPrintView /></Suspense>}
          />
          {/* Retired — merged into /schedule. Redirects so old bookmarks/links still work. */}
          <Route path="timetable" element={<Navigate to="/schedule" replace />} />
          <Route path="admin/diary" element={<Navigate to="/schedule" replace />} />
          {/* Retired — "Course View" (browsing into a course's lessons/syllabus) is
              gone entirely for students, list page and per-course detail page alike.
              Redirects so old bookmarks/links still land somewhere valid. */}
          <Route path="student/courses" element={<Navigate to="/student" replace />} />
          <Route path="student/courses/:courseId" element={<Navigate to="/student" replace />} />
          {/* Retired — Syllabus Builder now edits a course's title/description/core
              outcome directly, so the separate Planning page (the same `courses`
              collection, outcome-only) was redundant with it. */}
          <Route path="admin/planning" element={<Navigate to="/admin/syllabus" replace />} />
          <Route path="admin" element={<RequireCapability cap="adminArea"><Outlet /></RequireCapability>}>
            <Route index element={<AdminDashboard />} />
            <Route
              path="users"
              element={
                <Suspense fallback={<AdminRouteFallback />}>
                  <UserManagement />
                </Suspense>
              }
            />
            <Route
              path="students"
              element={
                <Suspense fallback={<AdminRouteFallback />}>
                  <StudentsPage />
                </Suspense>
              }
            />
            <Route path="syllabus" element={<SyllabusPage />} />
            <Route path="lessons" element={<SyllabusPage />} />
            <Route path="reports" element={<ReportsPage />} />
            <Route
              path="exam-print/:courseId/:examId"
              element={<Suspense fallback={<AdminRouteFallback />}><ExamPrintView /></Suspense>}
            />
          </Route>
          <Route path="mentor" element={<RequireCapability cap="mentorArea"><Outlet /></RequireCapability>}>
            <Route index element={<MentorDashboard />} />
            <Route path="students/:studentId" element={<MentorStudentProgress />} />
            <Route path="syllabus" element={<SyllabusPage />} />
            <Route path="reports" element={<ReportsPage />} />
            <Route
              path="exam-print/:courseId/:examId"
              element={<Suspense fallback={<AdminRouteFallback />}><ExamPrintView /></Suspense>}
            />
          </Route>
          <Route path="student" element={<RequireCapability cap="studentArea"><Outlet /></RequireCapability>}>
            <Route index element={<StudentDashboard />} />
            <Route path="planner" element={<StudentDailyPlanner />} />
            <Route path="history" element={<StudentHistory />} />
            <Route path="application" element={<Suspense fallback={<AdminRouteFallback />}><StudentApplicationPage /></Suspense>} />
          </Route>
          <Route
            path="exam-schedule"
            element={<RequireCapability cap="scheduleExams"><Suspense fallback={<AdminRouteFallback />}><ExamSchedulePage /></Suspense></RequireCapability>}
          />
          <Route
            path="exam-schedule/list"
            element={<RequireCapability cap="examList"><Suspense fallback={<AdminRouteFallback />}><ExamListPage /></Suspense></RequireCapability>}
          />
          <Route
            path="exam-pathway"
            element={<RequireCapability cap="studentArea"><Suspense fallback={<AdminRouteFallback />}><ExamSchedulePage mode="student" /></Suspense></RequireCapability>}
          />
          <Route path="profile" element={<ProfilePage />} />
          <Route path="exam" element={<ExamPage />} />
          <Route
            path="exam/:courseId/:examId/instructions"
            element={<Suspense fallback={<AdminRouteFallback />}><ExamInstructions /></Suspense>}
          />
          <Route
            path="exam/:courseId/:examId/run"
            element={<Suspense fallback={<AdminRouteFallback />}><ExamRunner /></Suspense>}
          />
          <Route
            path="exam/:courseId/:examId/results/:attemptId"
            element={<Suspense fallback={<AdminRouteFallback />}><ExamResults /></Suspense>}
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
