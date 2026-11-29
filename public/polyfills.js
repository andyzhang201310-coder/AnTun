/**
 * 老 WebView 兜底（Chromium < 69）。
 *
 * 2026-11-29 索尼电视实测：Android 9 + WebView 66.0.3359.158，
 * React 包一执行就抛 `TypeError: e.flatMap is not a function`，整页白屏。
 * Vite 的 target: es2015 只降级**语法**，不会补 API，所以这里手工补。
 *
 * 只用 ES5 写：这段代码要在比 bundle 更老的引擎上先跑起来。
 * 全部是特性检测 + 幂等赋值，现代 WebView / WebView2 上不会覆盖原生实现。
 */
(function () {
  'use strict'

  var DP = Object.defineProperty

  function def(obj, name, fn) {
    try {
      DP(obj, name, { configurable: true, writable: true, value: fn })
    } catch (e) {
      obj[name] = fn
    }
  }

  // ---- Array.prototype.flat / flatMap (Chromium 69) ----
  if (!Array.prototype.flat) {
    def(Array.prototype, 'flat', function flat() {
      var depth = arguments.length ? Number(arguments[0]) : 1
      if (isNaN(depth)) depth = 0
      var src = Array.prototype.slice.call(this)
      if (depth < 1) return src
      var out = []
      for (var i = 0; i < src.length; i++) {
        if (Array.isArray(src[i])) {
          var inner = Array.prototype.flat.call(src[i], depth - 1)
          for (var j = 0; j < inner.length; j++) out.push(inner[j])
        } else {
          out.push(src[i])
        }
      }
      return out
    })
  }

  if (!Array.prototype.flatMap) {
    def(Array.prototype, 'flatMap', function flatMap(cb, thisArg) {
      if (this == null) throw new TypeError('Array.prototype.flatMap called on null or undefined')
      if (typeof cb !== 'function') throw new TypeError(cb + ' is not a function')
      var O = Object(this)
      var len = O.length >>> 0
      var out = []
      for (var i = 0; i < len; i++) {
        if (i in O) {
          var v = cb.call(thisArg, O[i], i, O)
          if (Array.isArray(v)) {
            for (var j = 0; j < v.length; j++) out.push(v[j])
          } else {
            out.push(v)
          }
        }
      }
      return out
    })
  }

  // ---- Array / String .at (Chromium 92) ----
  if (!Array.prototype.at) {
    def(Array.prototype, 'at', function at(n) {
      var len = this.length >>> 0
      n = Math.trunc(n) || 0
      if (n < 0) n += len
      return n < 0 || n >= len ? undefined : this[n]
    })
  }
  if (!String.prototype.at) {
    def(String.prototype, 'at', function at(n) {
      var s = String(this)
      var len = s.length
      n = Math.trunc(n) || 0
      if (n < 0) n += len
      return n < 0 || n >= len ? undefined : s.charAt(n)
    })
  }

  // ---- Object.fromEntries (Chromium 73) / Object.hasOwn (93) ----
  if (!Object.fromEntries) {
    def(Object, 'fromEntries', function fromEntries(it) {
      if (it == null) throw new TypeError('Object.fromEntries requires an iterable')
      var pairs = typeof it.entries === 'function' && !Array.isArray(it)
        ? Array.prototype.slice.call(it.entries())
        : Array.prototype.slice.call(it)
      var o = {}
      for (var i = 0; i < pairs.length; i++) o[pairs[i][0]] = pairs[i][1]
      return o
    })
  }
  if (!Object.hasOwn) {
    def(Object, 'hasOwn', function hasOwn(o, k) {
      return Object.prototype.hasOwnProperty.call(o, k)
    })
  }

  // ---- String.replaceAll (Chromium 85) ----
  if (!String.prototype.replaceAll) {
    def(String.prototype, 'replaceAll', function replaceAll(pat, rep) {
      var s = String(this)
      if (pat instanceof RegExp) {
        if (!pat.global) throw new TypeError('replaceAll must be called with a global RegExp')
        return s.replace(pat, rep)
      }
      var needle = String(pat)
      if (needle === '') return s.split('').join(String(rep)) // 近似实现，够用
      return s.split(needle).join(String(rep))
    })
  }

  // ---- Array.findLast / findLastIndex (Chromium 97) ----
  if (!Array.prototype.findLast) {
    def(Array.prototype, 'findLast', function findLast(cb, thisArg) {
      for (var i = this.length - 1; i >= 0; i--) if (cb.call(thisArg, this[i], i, this)) return this[i]
      return undefined
    })
  }
  if (!Array.prototype.findLastIndex) {
    def(Array.prototype, 'findLastIndex', function findLastIndex(cb, thisArg) {
      for (var i = this.length - 1; i >= 0; i--) if (cb.call(thisArg, this[i], i, this)) return i
      return -1
    })
  }

  // ---- Promise.allSettled (Chromium 76) / Promise.any (85) ----
  if (!Promise.allSettled) {
    Promise.allSettled = function (list) {
      return Promise.all(
        Array.prototype.map.call(list, function (p) {
          return Promise.resolve(p).then(
            function (value) { return { status: 'fulfilled', value: value } },
            function (reason) { return { status: 'rejected', reason: reason } }
          )
        })
      )
    }
  }
  if (!Promise.any) {
    Promise.any = function (list) {
      return new Promise(function (resolve, reject) {
        var arr = Array.prototype.slice.call(list)
        var errors = []
        var left = arr.length
        if (!left) return reject(new Error('All promises were rejected'))
        arr.forEach(function (p, i) {
          Promise.resolve(p).then(resolve, function (e) {
            errors[i] = e
            if (--left === 0) reject(new Error('All promises were rejected'))
          })
        })
      })
    }
  }

  // ---- globalThis (Chromium 71) / queueMicrotask (71) ----
  if (typeof globalThis === 'undefined') {
    try { def(window, 'globalThis', window) } catch (e) { window.globalThis = window }
  }
  if (!window.queueMicrotask) {
    window.queueMicrotask = function (cb) {
      Promise.resolve().then(cb).catch(function (e) {
        setTimeout(function () { throw e }, 0)
      })
    }
  }

  // ---- Element.replaceChildren (Chromium 86) ----
  if (window.Element && !Element.prototype.replaceChildren) {
    def(Element.prototype, 'replaceChildren', function replaceChildren() {
      while (this.firstChild) this.removeChild(this.firstChild)
      for (var i = 0; i < arguments.length; i++) {
        var n = arguments[i]
        this.appendChild(typeof n === 'object' ? n : document.createTextNode(String(n)))
      }
    })
  }

  // ---- crypto.randomUUID (Chromium 92) ----
  if (window.crypto && !window.crypto.randomUUID) {
    try {
      def(window.crypto, 'randomUUID', function randomUUID() {
        var b = new Uint8Array(16)
        window.crypto.getRandomValues(b)
        b[6] = (b[6] & 0x0f) | 0x40
        b[8] = (b[8] & 0x3f) | 0x80
        var h = []
        for (var i = 0; i < 16; i++) h.push((b[i] + 0x100).toString(16).slice(1))
        return h.slice(0, 4).join('') + '-' + h.slice(4, 6).join('') + '-' + h.slice(6, 8).join('') +
          '-' + h.slice(8, 10).join('') + '-' + h.slice(10, 16).join('')
      })
    } catch (e) { /* 只读对象，跳过 */ }
  }

  // ---- structuredClone (Chromium 98) ----
  if (!window.structuredClone) {
    window.structuredClone = function (v) {
      return v === undefined ? v : JSON.parse(JSON.stringify(v))
    }
  }
})()
