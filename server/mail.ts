import nodemailer from 'nodemailer';
import type { Role } from '../shared/api.ts';
import type { MailLocale } from '../shared/forms.ts';
import { config, type SmtpConfig } from './config.ts';
import { log } from './log.ts';
import { keyExchangeOptions } from './tls-groups.ts';

/**
 * Outgoing email (invitations, password resets) through the SMTP server of
 * SMTP_*. Links are built from PUBLIC_URL only (see config.ts).
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export const mailEnabled = () => config.smtp !== null;

export function transportOptions(smtp: SmtpConfig) {
  const implicitTls = smtp.tls === 'tls' || (smtp.tls === 'auto' && smtp.port === 465);
  return {
    host: smtp.host,
    port: smtp.port,
    secure: implicitTls,
    // Unless explicitly allowed, refuse to send credentials or links in clear text.
    requireTLS: !implicitTls && smtp.tls !== 'none',
    ignoreTLS: smtp.tls === 'none',
    auth: smtp.user ? { user: smtp.user, pass: smtp.password ?? '' } : undefined,
    tls: { minVersion: 'TLSv1.2' as const, ...keyExchangeOptions() },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  };
}

let transporter: ReturnType<typeof nodemailer.createTransport> | null = null;

/** Replaceable in tests. Throws when the SMTP server refuses the message. */
export const mailer = {
  async send(message: MailMessage): Promise<void> {
    if (!config.smtp) throw new Error('Email is not configured (SMTP_HOST)');
    transporter ??= nodemailer.createTransport(transportOptions(config.smtp));
    await transporter.sendMail({ from: config.smtp.from, ...message });
  },
};

/** Send, logging failures instead of throwing: for requests that must not reveal the outcome. */
export function sendInBackground(message: MailMessage, context: string) {
  mailer.send(message).catch((err) => log.error({ err, context }, 'email not sent'));
}

/** A link into the app (`#/link/<token>`), on the configured public address. */
export const accountLinkUrl = (token: string) => `${config.publicUrl}/#/link/${token}`;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const formatDate = (at: number, locale: MailLocale) =>
  new Date(at).toLocaleString(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

const ROLE_NAMES: Record<MailLocale, Record<Role, string>> = {
  en: { viewer: 'viewer', operator: 'operator', admin: 'administrator' },
  fr: { viewer: 'observateur', operator: 'opérateur', admin: 'administrateur' },
};

/** Paragraphs of plain text, with `{link}` standing for the action link. */
function compose(to: string, subject: string, paragraphs: string[], link: { url: string; label: string } | null): MailMessage {
  const text = paragraphs.map((p) => p.replace('{link}', link ? link.url : '')).join('\n\n');
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#1b2026;max-width:560px">',
    ...paragraphs.map((p) =>
      p === '{link}' && link
        ? `<p><a href="${escapeHtml(link.url)}" style="display:inline-block;padding:10px 18px;background:#15a061;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(link.label)}</a></p>` +
          `<p style="font-size:13px;color:#5f6b78;word-break:break-all">${escapeHtml(link.url)}</p>`
        : `<p>${escapeHtml(p)}</p>`,
    ),
    '</div>',
  ].join('');
  return { to, subject, text, html };
}

export function invitationEmail(o: { to: string; token: string; role: Role; invitedBy: string; expiresAt: number; locale: MailLocale }) {
  const url = accountLinkUrl(o.token);
  const role = ROLE_NAMES[o.locale][o.role];
  const date = formatDate(o.expiresAt, o.locale);
  return o.locale === 'fr'
    ? compose(o.to, 'Invitation à Bambu Controller', [
        `${o.invitedBy} vous invite sur Bambu Controller (${config.publicUrl}) en tant que ${role}.`,
        'Créez votre compte avec ce lien :',
        '{link}',
        `Il fonctionne une seule fois, jusqu’au ${date}. Si vous ne vous attendiez pas à ce message, ignorez-le.`,
      ], { url, label: 'Créer mon compte' })
    : compose(o.to, 'Your invitation to Bambu Controller', [
        `${o.invitedBy} invited you to Bambu Controller (${config.publicUrl}) as ${role}.`,
        'Create your account with this link:',
        '{link}',
        `It works once, until ${date}. If you weren't expecting this email, ignore it.`,
      ], { url, label: 'Create my account' });
}

export function passwordResetEmail(o: { to: string; token: string; username: string; expiresAt: number; locale: MailLocale }) {
  const url = accountLinkUrl(o.token);
  const date = formatDate(o.expiresAt, o.locale);
  return o.locale === 'fr'
    ? compose(o.to, 'Réinitialisation de votre mot de passe Bambu Controller', [
        `Une réinitialisation du mot de passe a été demandée pour le compte ${o.username} sur Bambu Controller (${config.publicUrl}).`,
        'Choisissez un nouveau mot de passe avec ce lien :',
        '{link}',
        `Il fonctionne une seule fois, jusqu’au ${date}. Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : votre mot de passe ne change pas.`,
      ], { url, label: 'Choisir un mot de passe' })
    : compose(o.to, 'Reset your Bambu Controller password', [
        `A password reset was requested for the account ${o.username} on Bambu Controller (${config.publicUrl}).`,
        'Choose a new password with this link:',
        '{link}',
        `It works once, until ${date}. If you didn't ask for it, ignore this email: your password stays the same.`,
      ], { url, label: 'Choose a password' });
}

export function testEmail(o: { to: string; locale: MailLocale }) {
  return o.locale === 'fr'
    ? compose(o.to, 'Test d’envoi Bambu Controller', [
        `Les emails de Bambu Controller (${config.publicUrl}) fonctionnent : invitations et réinitialisations de mot de passe peuvent être envoyées.`,
      ], null)
    : compose(o.to, 'Bambu Controller test email', [
        `Email from Bambu Controller (${config.publicUrl}) works: invitations and password resets can be sent.`,
      ], null);
}
