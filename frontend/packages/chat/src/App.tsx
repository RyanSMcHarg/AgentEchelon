import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AuthProvider, useAuth, LoginScreen, ForgotPasswordScreen, ErrorBoundary, takeInvitationOutcome, restorePendingInvitation,
  peekPendingUpgrade, settlePendingUpgrade, requestClaimAccount, takeUpgradeOutcome, type InvitationOutcome, type UpgradeOutcome, type PhoneToVerify,
  useDeploymentClassificationsReady,
} from '@ae/shared';
import { ArrivalNotice } from './components/ArrivalNotice';
import { PhoneVerification } from './components/PhoneVerification';
import { AwsClientProvider, useAwsClient } from './providers/AwsClientProvider';
import { MessagingProvider } from './providers/MessagingProvider';
import { ConversationProvider, useConversations } from './providers/ConversationProvider.chime';
import { MeetingProvider } from '@ae/shared/meeting/providers/MeetingProvider.tsx';
import { MeetingSignalsProvider } from '@ae/shared/meeting/providers/meetingSignals.tsx';
import MeetingWindow from './components/meeting/MeetingWindow';
import DashboardWindow, { dashboardWindowRequest } from './components/DashboardWindow';
import './components/DashboardWindow.css';
import IncomingRing from './components/meeting/IncomingRing';
import { isMeetingEnabled } from '@ae/shared/meeting/services/meetingService.ts';
import { meetingWindowRequest } from './utils/meetingWindow';
import RegistrationScreen from './components/RegistrationScreen';
import EmailVerificationScreen from './components/EmailVerificationScreen';
import Header from './components/Header';
import ConversationList from './components/ConversationList';
import { OpenWorkItems } from './components/OpenWorkItems';
import ConversationInterface from './components/ConversationInterface';
import MessageInput from './components/MessageInput';
import NewConversationModal from './components/NewConversationModal';
import DeploymentStatusBanner from './components/DeploymentStatusBanner';
import AccountSettingsModal from './components/AccountSettingsModal';
import { isEmailPreferencesConfigured } from './services/noticePreferencesService';
import { completeLink, isVendorLinkingConfigured, linkReturnOf, VendorLinkError } from './services/vendorLinkService';
import '@ae/shared/styles/App.css';
import { useConversationDeepLink } from './hooks/useConversationDeepLink';
import { useStepUpLink } from './hooks/useStepUpLink';
import { useSurfaceLink } from './hooks/useSurfaceLink';
import SurfaceLinkConfirm from './components/SurfaceLinkConfirm';

type AuthView = 'login' | 'register' | 'verify' | 'success' | 'forgot';

function AppContent() {
  const {
    isAuthenticated, isLoading, login, register, passwordChallenge, completeNewPassword,
    mfaChallenge, completeMfa, forgotPassword, confirmForgotPassword, resendCode,
    signInIssuers, signInWithIssuer, redirectError, clearRedirectError, idToken, logout,
  } = useAuth();
  const { isInitialized, userArn } = useAwsClient();
  // THE DEPLOYMENT'S CLASSIFICATIONS, loaded once signed in (`GET /classifications`); the build's fallback serves
  // the registration screen before sign-in.
  const classificationsReady = useDeploymentClassificationsReady(isAuthenticated ? idToken : null);
  const { t } = useTranslation();
  const { activeConversation, selectConversation, clearActiveConversation } = useConversations();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [authView, setAuthView] = useState<AuthView>('login');
  const [registeredEmail, setRegisteredEmail] = useState('');
  // WHAT A SIGN-IN INVITATION CAME TO (M-10): the conversation it opened, or the settled refusal to show.
  const [invitationOutcome, setInvitationOutcome] = useState<InvitationOutcome | null>(null);
  // WHAT KEEPING A WIDGET VISIT CAME TO (paths A and B): the conversation it continues in, or why not.
  const [upgradeOutcome, setUpgradeOutcome] = useState<UpgradeOutcome | null>(null);
  // A NUMBER THE CLAIMED REGISTRATION HOLDS, offered for verification by a call until the person verifies it or sets it aside.
  const [phoneToVerify, setPhoneToVerify] = useState<PhoneToVerify | null>(null);
  const [upgradeRetrying, setUpgradeRetrying] = useState(false);
  // One redemption at a time: a claim is single-use, so a second call in flight would read as used.
  const claiming = useRef(false);
  // ACCOUNT SETTINGS: opened from the account menu, or by `?settings=email-preferences`, the link an email's
  // preference page carries, which lands on the email section. Email is offered only when the deployment sends it.
  const emailPreferencesOffered = isEmailPreferencesConfigured();
  const [settingsOpen, setSettingsOpen] = useState<null | 'account' | 'email' | 'linked'>(null);
  // A VENDOR ACCOUNT LINK the vendor returned this tab from (`/connectors/link?code&state`): completed once, on the person's
  // own session, and its outcome shown in Account settings.
  const vendorLinkingOffered = isVendorLinkingConfigured();
  const [linkOutcome, setLinkOutcome] = useState<string | null>(null);
  const completingLink = useRef(false);
  // THE MEETING WINDOW (`?meeting=<conversation id>`): read once at load and kept through sign-in, where the deployment
  // serves meetings.
  const [meetingWindowFor] = useState(() => (isMeetingEnabled() ? meetingWindowRequest() : null));
  // A CONVERSATION'S DASHBOARD ALONE (`?conversation=<id>&view=dashboard`, a client surface's link), read again once signed in: a
  // sign-in through an issuer returns to the address it started from only then.
  const [dashboardWindowFor, setDashboardWindowFor] = useState(() => dashboardWindowRequest());
  useEffect(() => { if (isAuthenticated) setDashboardWindowFor(dashboardWindowRequest()); }, [isAuthenticated]);

  // A link that names a conversation opens it, once (share and proactive-briefing emails), and a conversation link in a
  // message opens in place. The meeting window shows its one meeting's conversation, so it opens neither.
  useConversationDeepLink(isAuthenticated && isInitialized && !meetingWindowFor && !dashboardWindowFor, selectConversation);
  // A sign-in link (`?stepUp=<token>`) opens the decision a text or an email reply held, in its conversation's composer.
  useStepUpLink(isAuthenticated && isInitialized && !meetingWindowFor, userArn, selectConversation);
  // A link offer from a client surface (`?linkAccount=<connector>.<token>`) is read, never spent: the person confirms the account it
  // names, which Sign in with Slack then proves is theirs, or says it is not them.
  const surfaceLink = useSurfaceLink(isAuthenticated && isInitialized && !meetingWindowFor);
  useEffect(() => {
    if (!surfaceLink.error) return;
    setLinkOutcome(surfaceLink.error);
    setSettingsOpen('linked');
    surfaceLink.clear();
  }, [surfaceLink]);

  // `?settings=email-preferences` opens the screen once the person is signed in, and the URL is cleaned; `?settings=accounts`, the
  // link a client surface's app home carries, opens the account screen where linked accounts are.
  useEffect(() => {
    if (!isAuthenticated) return;
    const params = new URLSearchParams(window.location.search);
    const asked = params.get('settings');
    if (asked !== 'email-preferences' && asked !== 'accounts') return;
    if (asked === 'accounts') setSettingsOpen('account');
    else if (emailPreferencesOffered) setSettingsOpen('email');
    window.history.replaceState({}, '', window.location.pathname);
  }, [isAuthenticated, emailPreferencesOffered]);

  useEffect(() => {
    if (!isAuthenticated || completingLink.current) return;
    const returned = linkReturnOf(window.location);
    if (!returned) return;
    completingLink.current = true;
    window.history.replaceState({}, '', '/');
    const done = (outcome: string) => { setLinkOutcome(outcome); setSettingsOpen('linked'); };
    if ('error' in returned) { done(returned.error); return; }
    completeLink(returned.code, returned.state).then(
      () => done('linked'),
      (err: unknown) => done(err instanceof VendorLinkError ? err.code : 'generic'),
    );
  }, [isAuthenticated]);

  // A SIGN-IN INVITATION, once the first exchange has presented it: open its conversation, or say why not.
  useEffect(() => {
    if (!isAuthenticated || !isInitialized) return;
    const outcome = takeInvitationOutcome();
    if (!outcome) return;
    setInvitationOutcome(outcome);
    if ('joined' in outcome) void selectConversation(outcome.joined.split('/').pop() || '');
  }, [isAuthenticated, isInitialized, selectConversation]);

  // A VISIT KEPT FROM THE WIDGET, once the person is signed in: a bind's continuation is opened; a claim is
  // redeemed now, and its conversation opened; anything else is said, with what to do next.
  useEffect(() => {
    if (!isAuthenticated || !isInitialized) return;
    const open = (outcome: UpgradeOutcome) => {
      setUpgradeOutcome(outcome);
      if ('opened' in outcome && outcome.verifyPhone) setPhoneToVerify(outcome.verifyPhone);
      if ('opened' in outcome && outcome.opened) void selectConversation(outcome.opened.split('/').pop() || '');
    };
    const recorded = takeUpgradeOutcome();
    if (recorded) open(recorded);
    if (peekPendingUpgrade()?.kind !== 'claim' || !idToken || claiming.current) return;
    claiming.current = true;
    void settlePendingUpgrade(idToken)
      .then((o) => { if (o) { takeUpgradeOutcome(); open(o); } })
      .finally(() => { claiming.current = false; });
  }, [isAuthenticated, isInitialized, selectConversation, idToken]);

  const retryUpgrade = async () => {
    if (!idToken || upgradeRetrying || claiming.current) return;
    claiming.current = true;
    setUpgradeRetrying(true);
    try {
      const outcome = await settlePendingUpgrade(idToken);
      takeUpgradeOutcome();
      if (outcome) {
        setUpgradeOutcome(outcome);
        if ('opened' in outcome && outcome.verifyPhone) setPhoneToVerify(outcome.verifyPhone);
        if ('opened' in outcome && outcome.opened) void selectConversation(outcome.opened.split('/').pop() || '');
      }
    } finally {
      claiming.current = false;
      setUpgradeRetrying(false);
    }
  };

  if (isLoading) {
    return (
      <div className="app-loading">
        <div className="app-loading-spinner"></div>
        <p>Loading...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    if (authView === 'verify' && registeredEmail) {
      return (
        <EmailVerificationScreen
          email={registeredEmail}
          onVerified={() => setAuthView('success')}
          onResend={resendCode}
          onBackToLogin={() => {
            setAuthView('login');
            setRegisteredEmail('');
          }}
        />
      );
    }

    if (authView === 'success') {
      return (
        <div className="registration-success-screen">
          <div className="success-container">
            <div className="success-icon">✓</div>
            <h1>Email Verified!</h1>
            <p>Your email has been successfully verified.</p>
            <p>An administrator will review and approve your account shortly.</p>
            <button
              className="success-button"
              onClick={() => {
                setAuthView('login');
                setRegisteredEmail('');
              }}
            >
              Go to Sign In
            </button>
          </div>
        </div>
      );
    }

    if (authView === 'register') {
      return (
        <RegistrationScreen
          onRegister={async (email, password, tier) => {
            await register(email, password, tier);
            setRegisteredEmail(email);
            setAuthView('verify');
          }}
          onSwitchToLogin={() => setAuthView('login')}
        />
      );
    }

    if (authView === 'forgot') {
      return (
        <ForgotPasswordScreen
          onRequestReset={forgotPassword}
          onConfirmReset={confirmForgotPassword}
          onBackToLogin={() => setAuthView('login')}
        />
      );
    }

    const pendingClaim = peekPendingUpgrade();
    const pendingClaimToken = pendingClaim?.kind === 'claim' ? pendingClaim.token : null;
    return (
      <LoginScreen
        onLogin={login}
        onSwitchToRegister={() => setAuthView('register')}
        passwordChallenge={passwordChallenge}
        onSetNewPassword={completeNewPassword}
        mfaChallenge={mfaChallenge}
        onCompleteMfa={completeMfa}
        onForgotPassword={() => setAuthView('forgot')}
        signInIssuers={signInIssuers}
        onSignInWithIssuer={signInWithIssuer}
        redirectError={redirectError}
        onDismissRedirectError={clearRedirectError}
        // OPENED FROM A CLAIM LINK: a person approved from the widget may have no account yet, so the link itself asks for one.
        {...(pendingClaimToken ? { onRequestOneTimePassword: (address: string) => requestClaimAccount(pendingClaimToken, address) } : {})}
      />
    );
  }

  // The admin console is a SEPARATE app (AgentEchelonAdminApp, admin.html /
  // admin-main.tsx) served from its own origin — it is NOT a route in this chat
  // SPA. The chat bundle therefore carries no operator code or admin endpoints;
  // assert-no-admin-in-chat.mjs pins that invariant. See DESIGN-SEPARATE-ADMIN-APP.md.
  // Signed in: conversations, badges and pickers render with the deployment's set once it has answered.
  if (!classificationsReady) {
    return (
      <div className="app-loading">
        <div className="app-loading-spinner"></div>
        <p>Loading...</p>
      </div>
    );
  }

  if (dashboardWindowFor) return <DashboardWindow conversationId={dashboardWindowFor} />;
  if (meetingWindowFor) return <MeetingWindow conversationId={meetingWindowFor} />;

  return (
    <div className="app">
      <Header onOpenSettings={() => setSettingsOpen('account')} />
      {isMeetingEnabled() && <IncomingRing />}
      {surfaceLink.pending && (
        <SurfaceLinkConfirm pending={surfaceLink.pending} onDone={(outcome) => { surfaceLink.clear(); setLinkOutcome(outcome); setSettingsOpen('linked'); }} />
      )}
      <ArrivalNotice
        invitation={invitationOutcome}
        upgrade={upgradeOutcome}
        retrying={upgradeRetrying}
        onRetry={() => void retryUpgrade()}
        onSignOutAndContinue={(token) => {
          // The invitation is pending again for the next sign-in, which a new account makes; this account is not bound.
          restorePendingInvitation(token);
          setInvitationOutcome(null);
          void logout();
        }}
        onDismiss={() => { setInvitationOutcome(null); setUpgradeOutcome(null); }}
      />
      {phoneToVerify && idToken && <PhoneVerification phone={phoneToVerify} idToken={idToken} onDone={() => setPhoneToVerify(null)} />}
      {/* `has-active` drives the mobile master-detail swap: below the breakpoint the
          list is shown until a conversation is active, then the detail pane takes over
          (the two panes stay side by side on desktop). */}
      <div className={`app-content${activeConversation ? ' has-active' : ''}`}>
        <div className="app-sidebar">
          <div className="app-sidebar-header">
            <button className="app-new-conversation-btn" onClick={() => setIsModalOpen(true)}>
              <span>+</span> New conversation
            </button>
          </div>
          {/* Above the conversation list on purpose: an item you owe outranks the list of places you
              might go, and it is the one thing a returning user should see before choosing. */}
          <OpenWorkItems />
          <ConversationList onNewConversation={() => setIsModalOpen(true)} />
        </div>

        <div className="app-main">
          <button
            type="button"
            className="app-mobile-back"
            onClick={clearActiveConversation}
            aria-label={t('header.conversations')}
          >
            <span aria-hidden="true">&#8592;</span> {t('header.conversations')}
          </button>
          <ConversationInterface />
          {activeConversation && <MessageInput />}
        </div>
      </div>

      <NewConversationModal isOpen={isModalOpen} onClose={() => setIsModalOpen(false)} />
      <AccountSettingsModal
        isOpen={settingsOpen !== null}
        onClose={() => setSettingsOpen(null)}
        emailOffered={emailPreferencesOffered}
        focusEmail={settingsOpen === 'email'}
        linkingOffered={vendorLinkingOffered}
        linkOutcome={linkOutcome}
      />
    </div>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <DeploymentStatusBanner />
      <AuthProvider>
        <AwsClientProvider>
          <MessagingProvider>
            <ConversationProvider>
              {/* Inside the conversation providers: a meeting belongs to a conversation, and the chat runs beside it. It
                  holds no session until somebody joins, so a deployment without meetings spends nothing on it. */}
              <MeetingProvider>
                <MeetingSignalsProvider>
                  <AppContent />
                </MeetingSignalsProvider>
              </MeetingProvider>
            </ConversationProvider>
          </MessagingProvider>
        </AwsClientProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
