import React, { useEffect } from 'react';

import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import Register from './components/Register';
import RequestAccess from './components/RequestAccess';
import VerifyEmail from './components/VerifyEmail';
import ResendVerification from './components/ResendVerification';
import ForgotPassword from './components/ForgotPassword';
import ResetPassword from './components/ResetPassword';
import AppHeader from './components/AppHeader';
import EmailLink from './components/EmailLink';
import AcceptInvite from './components/AcceptInvite';
import Notice from './components/Notice';
import { GuestOnly, RequireAuth } from './components/RouteGuards';
import { startSessionKeeper, stopSessionKeeper } from './sessionKeeper';

function App() {

// Renews the token while the user is active; logs out after 30 minutes of inactivity
useEffect(() => {
    startSessionKeeper();
    return stopSessionKeeper;
}, []);
return (
    <Router>
      <div className="App">
        {/* The dark blue top bar: the institution's logo (if configured), the languages, the title */}
        <AppHeader />
        <Notice />

        <main>
          <Routes>
            <Route path="/login" element={<GuestOnly><Login /></GuestOnly>} />
            <Route path="/register" element={<GuestOnly><Register /></GuestOnly>} />
            {/* Not on the student list (user management Group 1): ask the admin to be added */}
            <Route path="/request-access" element={<GuestOnly><RequestAccess /></GuestOnly>} />
            <Route path="/dashboard" element={<RequireAuth><Dashboard /></RequireAuth>} />
            {/* The admin menu: one URL per section (admin round Group 5) */}
            <Route path="/admin/*" element={<RequireAuth><Dashboard /></RequireAuth>} />
            <Route path="/verify/:token" element={<VerifyEmail />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            {/* A new verification link (lost or expired); public, like forgot password */}
            <Route path="/resend-verification" element={<ResendVerification />} />
            <Route path="/reset-password/:token" element={<ResetPassword />} />
            <Route path="/email-link/:token" element={<EmailLink />} />
            <Route path="/invite/:token" element={<AcceptInvite />} />
            <Route path="/" element={<Navigate to="/login" />} />
            {/* Unknown address: to the login page (which forwards logged-in users to the dashboard) */}
            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </main>
      </div>
    </Router>
  );
}

export default App;