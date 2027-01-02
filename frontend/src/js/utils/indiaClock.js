'use strict';

const indiaTime = () => new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

/** Shows the time in India in `element` until it leaves the page. */
export function showIndiaClock(element) {
  if (!element) return;
  element.textContent = indiaTime();
  const timer = setInterval(() => {
    if (element.isConnected) element.textContent = indiaTime();
    else clearInterval(timer);
  }, 10000);
}
