'use strict';

/** The month in India right now, such as "January 2027". */
function currentMonthLabel(date = new Date()) {
  return date.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'long', year: 'numeric' });
}

module.exports = { currentMonthLabel };
