/**
 * The "access unavailable" screen.
 *
 * Plain DOM rather than React: it must be able to appear before the
 * application has mounted, and locking must not re-render or unmount the
 * application - an order being built is still there when access returns.
 *
 * This is only the visible half. Protected operations are refused by the
 * database guard whether or not this screen is showing.
 */

import {
  checkOnlineAuthorization,
  subscribeOnlineStatus,
  type OnlineStatus,
} from '@/services/onlineAuthorization';
import styles from './onlineLock.module.css';

/**
 * Returning to a background tab re-checks authorization first, which normally
 * takes a fraction of a second. Holding the screen back for that long avoids
 * a flash on every tab switch; database access is already refused meanwhile.
 */
const CHECKING_GRACE_MS = 1_000;

function createDialog(): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.id = 'online-lock';
  dialog.className = styles.lock ?? '';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'online-lock-title');
  dialog.setAttribute('aria-describedby', 'online-lock-text');

  const content = document.createElement('div');
  content.className = styles.content ?? '';

  const title = document.createElement('h1');
  title.id = 'online-lock-title';
  title.className = styles.title ?? '';
  title.textContent = 'Access unavailable';

  const text = document.createElement('p');
  text.id = 'online-lock-text';
  text.className = styles.text ?? '';
  text.textContent =
    'An active online connection and server authorization are required to use this application. Saved records have not been changed. Access resumes automatically once authorization is confirmed.';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = styles.button ?? '';
  button.textContent = 'Try again';
  button.addEventListener('click', () => {
    button.disabled = true;
    void checkOnlineAuthorization().finally(() => {
      button.disabled = false;
    });
  });

  content.append(title, text, button);
  dialog.append(content);

  // Escape must not dismiss the lock, nor reach the application's own
  // document-level shortcuts and close whatever the operator had open.
  dialog.addEventListener('cancel', (event) => event.preventDefault());
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') event.preventDefault();
    event.stopPropagation();
  });

  document.body.append(dialog);
  return dialog;
}

export function startOnlineLock(): void {
  const dialog = createDialog();
  let blocked = false;
  let everAuthorized = false;
  let graceTimer: number | undefined;

  const show = () => {
    blocked = true;
    if (dialog.open) return;
    // Browsers without modal dialogs still get the covering screen.
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  };

  const hide = () => {
    blocked = false;
    if (!dialog.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };

  // Some browsers allow a repeated Escape to force a dialog closed.
  dialog.addEventListener('close', () => {
    if (blocked) show();
  });

  const update = (status: OnlineStatus) => {
    window.clearTimeout(graceTimer);
    if (status === 'authorized') {
      everAuthorized = true;
      hide();
    } else if (status === 'locked') {
      show();
    } else if (everAuthorized && !document.hidden) {
      // During startup the boot spinner is already on screen instead.
      graceTimer = window.setTimeout(show, CHECKING_GRACE_MS);
    }
  };

  let status: OnlineStatus = 'checking';
  subscribeOnlineStatus((next) => {
    status = next;
    update(next);
  });
  document.addEventListener('visibilitychange', () => {
    if (status === 'checking') update(status);
  });
}
