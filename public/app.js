(function () {
  'use strict';

  var STORAGE_KEY = 'fixflow-web-sender';
  var STORAGE_KEY_CURRENCY = 'fixflow-web-currency';
  var CURRENCY_CODES = ['NGN', 'USD', 'GBP', 'GHS', 'KES', 'ZAR'];
  var MAX_MOCK_PHOTOS = 4;
  var input = document.getElementById('tester-input');
  var form = document.getElementById('tester-form');
  var sendButton = document.getElementById('send-button');
  var chatLog = document.getElementById('chat-log');
  var chatEmpty = document.getElementById('chat-empty');
  var errorBox = document.getElementById('tester-error');
  var statusLine = document.getElementById('tester-status');
  var senderLabel = document.getElementById('demo-sender');
  var resetButton = document.getElementById('reset-demo');
  var currencySelect = document.getElementById('tester-currency');
  var photosSelect = document.getElementById('tester-photos');
  var chips = document.querySelectorAll('.chip');
  var tabButtons = document.querySelectorAll('[data-tab-target]');
  var tabPanels = document.querySelectorAll('.tab-panel');

  function activateTab(selected) {
    if (!selected) return;
    var targetId = selected.getAttribute('data-tab-target');
    if (!targetId) return;
    for (var t = 0; t < tabButtons.length; t += 1) {
      var button = tabButtons[t];
      var isSelected = button === selected;
      button.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      button.setAttribute('tabindex', isSelected ? '0' : '-1');
    }
    for (var p = 0; p < tabPanels.length; p += 1) {
      tabPanels[p].hidden = tabPanels[p].id !== targetId;
    }
  }

  for (var tabIndex = 0; tabIndex < tabButtons.length; tabIndex += 1) {
    tabButtons[tabIndex].addEventListener('click', function (event) {
      activateTab(event.currentTarget);
    });
    tabButtons[tabIndex].addEventListener('keydown', function (event) {
      var currentIndex = Array.prototype.indexOf.call(tabButtons, event.currentTarget);
      var nextIndex = null;
      if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
      else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tabButtons.length - 1;
      if (nextIndex === null) return;
      event.preventDefault();
      activateTab(tabButtons[nextIndex]);
      tabButtons[nextIndex].focus();
    });
  }

  if (!input || !form || !sendButton || !chatLog) return;

  var sender = loadSender();
  var currency = loadCurrency();
  renderSender();
  if (currencySelect) currencySelect.value = currency;

  function isCurrencyCode(value) {
    return CURRENCY_CODES.indexOf(value) !== -1;
  }

  function loadCurrency() {
    try {
      var saved = window.localStorage.getItem(STORAGE_KEY_CURRENCY);
      if (saved && isCurrencyCode(saved)) return saved;
    } catch (error) {
      /* storage unavailable - use the NGN default for this page load */
    }
    return 'NGN';
  }

  function saveCurrency(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY_CURRENCY, value);
    } catch (error) {
      /* storage unavailable - the demo still works for this page load */
    }
  }

  function currentCurrency() {
    if (currencySelect && isCurrencyCode(currencySelect.value)) return currencySelect.value;
    return isCurrencyCode(currency) ? currency : 'NGN';
  }

  function currentPhotoCount() {
    if (!photosSelect) return 0;
    var count = Number(photosSelect.value);
    if (!Number.isInteger(count) || count < 0 || count > MAX_MOCK_PHOTOS) return 0;
    return count;
  }

  function resetPhotoCount() {
    if (photosSelect && photosSelect.value !== '0') photosSelect.value = '0';
  }

  function applyCurrency(value) {
    if (!isCurrencyCode(value)) return;
    currency = value;
    if (currencySelect) currencySelect.value = value;
    saveCurrency(value);
  }

  function makeSenderId() {
    var random = '';
    if (window.crypto && window.crypto.getRandomValues) {
      var bytes = new Uint8Array(4);
      window.crypto.getRandomValues(bytes);
      for (var i = 0; i < bytes.length; i += 1) {
        random += ('0' + bytes[i].toString(16)).slice(-2);
      }
    } else {
      random = Math.floor(Math.random() * 0xffffffff).toString(16);
    }
    return 'shop-' + random;
  }

  function loadSender() {
    try {
      var saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && /^[a-z0-9][a-z0-9-]{0,40}$/i.test(saved)) return saved;
      var created = makeSenderId();
      window.localStorage.setItem(STORAGE_KEY, created);
      return created;
    } catch (error) {
      return makeSenderId();
    }
  }

  function saveSender(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (error) {
      /* storage unavailable - the demo still works for this page load */
    }
  }

  function renderSender() {
    if (senderLabel) senderLabel.textContent = sender;
  }

  function setBusy(busy) {
    sendButton.disabled = busy;
    sendButton.textContent = busy ? 'Sending...' : 'Send';
  }

  function showError(message) {
    if (!errorBox) return;
    if (!message) {
      errorBox.hidden = true;
      errorBox.textContent = '';
      return;
    }
    errorBox.hidden = false;
    errorBox.textContent = message;
  }

  function setStatus(message) {
    if (statusLine) statusLine.textContent = message;
  }

  function appendMessage(kind, text, meta) {
    if (chatEmpty) chatEmpty.hidden = true;
    var wrapper = document.createElement('div');
    wrapper.className = 'chat-msg chat-msg--' + kind;

    if (meta) {
      var metaLine = document.createElement('span');
      metaLine.className = 'chat-msg-meta';
      metaLine.textContent = meta;
      wrapper.appendChild(metaLine);
    }

    wrapper.appendChild(document.createTextNode(text));
    chatLog.appendChild(wrapper);
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function clearChat() {
    chatLog.textContent = '';
    if (chatEmpty) {
      chatLog.appendChild(chatEmpty);
      chatEmpty.hidden = false;
    }
  }

  function formatMs(ms) {
    return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s';
  }

  async function sendMessage(rawText) {
    var message = String(rawText || '').trim();
    var photoCount = currentPhotoCount();
    if (!message && photoCount === 0) {
      showError('Type a message first, for example START. Or choose a mock photo count to test an image-only message.');
      input.focus();
      return;
    }

    showError('');
    setBusy(true);
    setStatus(photoCount > 0 ? 'Sending to the deterministic brain with ' + photoCount + ' mock photo(s)...' : 'Sending to the deterministic brain...');
    appendMessage('user', message || '[photo]' + (photoCount > 1 ? ' x' + photoCount : ''));

    var startedAt = performance.now();
    try {
      var response = await fetch('/api/brain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender: sender, message: message, currency: currentCurrency(), photos: photoCount }),
      });
      var elapsed = performance.now() - startedAt;
      var data = null;
      try {
        data = await response.json();
      } catch (error) {
        data = null;
      }

      if (!response.ok) {
        var detail = data && data.error ? data.error : 'HTTP ' + response.status;
        var hint = data && data.hint ? ' ' + data.hint : '';
        appendMessage('bot', 'Could not reach the brain (' + detail + ').' + hint);
        setStatus('Request failed in ' + formatMs(elapsed) + '.');
        return;
      }

      if (data && data.currency) applyCurrency(data.currency);

      appendMessage('bot', data.reply, 'FixFlow AI - ' + data.intent);
      resetPhotoCount();
      setStatus('Replied in ' + formatMs(elapsed) + ' - intent: ' + data.intent + ' - currency: ' + currentCurrency());
    } catch (error) {
      appendMessage('bot', 'Network error - the local server may be down. Start it with npm start and try again.');
      setStatus('Request failed.');
    } finally {
      setBusy(false);
    }
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var text = input.value;
    input.value = '';
    sendMessage(text);
  });

  for (var i = 0; i < chips.length; i += 1) {
    chips[i].addEventListener('click', function (event) {
      var fill = event.currentTarget.getAttribute('data-fill');
      if (!fill) return;
      input.value = fill;
      input.focus();
    });
  }

  if (currencySelect) {
    currencySelect.addEventListener('change', function () {
      if (isCurrencyCode(currencySelect.value)) saveCurrency(currencySelect.value);
      setStatus('Display currency set to ' + currentCurrency() + '. Send a command and amounts will render in it.');
    });
  }

  if (photosSelect) {
    photosSelect.addEventListener('change', function () {
      var count = currentPhotoCount();
      setStatus(count > 0
        ? 'Mock photo count set to ' + count + ' for the next message (metadata only, no upload).'
        : 'Mock photo count off. The next message is text only.');
    });
  }

  if (resetButton) {
    resetButton.addEventListener('click', function () {
      sender = makeSenderId();
      saveSender(sender);
      renderSender();
      applyCurrency('NGN');
      resetPhotoCount();
      clearChat();
      showError('');
      setStatus('Started a fresh demo shop. Its first job will be FF-001, currency NGN.');
      input.value = 'START';
      input.focus();
    });
  }
})();
