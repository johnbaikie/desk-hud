const Service = require("../../backend/services/Service");
const fetch = require('node-fetch');
const storage = require('node-persist');

// Prices come from Yahoo Finance's chart endpoint (unofficial, no key): one
// request per symbol gives the quote and six months of daily closes. A symbol
// Yahoo can't answer falls back to StockData (stockdata.apiKey, optional),
// whose free plan allows ~100 requests a day: quotes for all symbols take one
// request; daily history takes one request per symbol.
const QUOTES_INTERVAL = 20*60*1000
const DAILY_INTERVAL = 6*60*60*1000
const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart'
const USER_AGENT = 'desk-hud (https://github.com/johnbaikie/desk-hud)'
const REQUEST_TIMEOUT = 20*1000

class StocksService extends Service {

  constructor(config, io, webApp) {
    super(config, io, webApp, 'stocks')
    this._loop1 = null
    this._loop2 = null
    this._quotes = null // {updated, bySymbol: {IBM: {name, price, dayOpen, ...}}}
    this._daily = null  // {updated, bySymbol: {IBM: [{date, close}]}}, newest first
    this._fromYahoo = new Set() // symbols whose history came from Yahoo on the last refresh
  }

  // stockdata.symbol may be "IBM", "ORCL,IBM" or ["ORCL", "IBM"]
  _getSymbols() {
    const value = this.config.getProp('stockdata.symbol')
    const list = Array.isArray(value) ? value : String(value).split(',')
    return [...new Set(list.map(s => String(s).trim().toUpperCase()).filter(s => s))]
  }

  // cached data is reused only if it covers every configured symbol
  _covers(cache, symbols) {
    return !!cache && !!cache.bySymbol && symbols.every(s => cache.bySymbol[s])
  }

  async start() {
    const symbols = this._getSymbols()
    const quotes = await storage.getItem('stocks.v2.quotes')
    const daily = await storage.getItem('stocks.v2.daily')
    this._quotes = this._covers(quotes, symbols) ? quotes : null
    this._daily = this._covers(daily, symbols) ? daily : null

    if(this._loop1) {
      clearInterval(this._loop1)
    }
    if(this._loop2) {
      clearInterval(this._loop2)
    }
    this._loop1 = setInterval(() => this.updateQuotes(), QUOTES_INTERVAL)
    this._loop2 = setInterval(() => this.updateDaily(), DAILY_INTERVAL)

    // after a restart, only refetch what is missing or stale
    const now = Date.now()
    // (Yahoo's answer carries the history too; StockData then fills in the rest)
    const dailyStale = !this._daily || now - this._daily.updated > DAILY_INTERVAL
    if(!this._quotes || now - this._quotes.updated > QUOTES_INTERVAL || dailyStale) {
      await this.updateQuotes()
    }
    if(dailyStale) {
      setTimeout(async () => await this.updateDaily(), 1000)
    }
  }

  _createMessage() {
    if(!this._quotes || !this._daily) {
      this.logger.log('Unable to create full stocks message', {quotes: !!this._quotes, daily: !!this._daily})
      return null
    }
    const stocks = this._getSymbols()
      .filter(symbol => this._quotes.bySymbol[symbol])
      .map(symbol => ({
        symbol,
        ...this._quotes.bySymbol[symbol],
        // daily closes, oldest first (about 6 months)
        history: (this._daily.bySymbol[symbol] || []).map(d => d.close).reverse(),
      }))
    return {stocks, error: null}
  }

  async welcomeClient(socket) {
    const msg = this._createMessage()
    if(msg) {
      this.emit(msg, socket)
    }
  }

  _emitUpdate() {
    const msg = this._createMessage()
    if(msg) {
      this.emit(msg)
    }
  }

  async updateQuotes() {
    try {
      const symbols = this._getSymbols()
      const quotes = {}
      const daily = {}
      for(const symbol of symbols) {
        try {
          const y = await this._yahoo(symbol)
          quotes[symbol] = y.quote
          daily[symbol] = y.daily
        } catch(err) {
          this.logger.warn(`Yahoo ${symbol}: ${err.message || err}`)
        }
      }
      this._fromYahoo = new Set(Object.keys(daily))
      const missing = symbols.filter(s => !quotes[s])
      if(missing.length && this._stockDataKey()) {
        try {
          Object.assign(quotes, await this._stockDataQuotes(missing))
        } catch(err) {
          this.logger.warn(`StockData fallback failed: ${this._redact(err)}`)
        }
      }
      if(!Object.keys(quotes).length) throw new Error('No stock prices returned')
      // keep the last good quote of a symbol that failed this time
      const old = (this._quotes && this._quotes.bySymbol) || {}
      this._quotes = {updated: Date.now(), bySymbol: {...old, ...quotes}}
      await storage.setItem('stocks.v2.quotes', this._quotes)
      if(Object.keys(daily).length) {
        const oldDaily = (this._daily && this._daily.bySymbol) || {}
        // Yahoo's history refreshes with every quote; StockData's on its own cycle
        const updated = this._daily && symbols.some(s => !daily[s]) ? this._daily.updated : Date.now()
        this._daily = {updated, bySymbol: {...oldDaily, ...daily}}
        await storage.setItem('stocks.v2.daily', this._daily)
      }
      this._emitUpdate()
    } catch(err) {
      this._handleError('quotes', err, this._quotes)
    }
  }

  // daily history from StockData, for the symbols Yahoo didn't answer
  async updateDaily() {
    const symbols = this._getSymbols().filter(s => !this._fromYahoo.has(s))
    if(!symbols.length) return
    const apiKey = this._stockDataKey()
    if(!apiKey) return
    try {
      const bySymbol = {}
      // the eod endpoint does not label rows by ticker, so ask one symbol at a time
      for(const symbol of symbols) {
        const json = await this._request('eod', apiKey, symbol)
        bySymbol[symbol] = json.data.map(d => ({date: d.date, close: d.close}))
      }
      const old = (this._daily && this._daily.bySymbol) || {}
      this._daily = {updated: Date.now(), bySymbol: {...old, ...bySymbol}}
      await storage.setItem('stocks.v2.daily', this._daily)
      this._emitUpdate()
    } catch(err) {
      this._handleError('daily history', err, this._daily)
    }
  }

  // one symbol from Yahoo: {quote, daily}
  async _yahoo(symbol) {
    const url = `${YAHOO}/${encodeURIComponent(symbol)}?range=6mo&interval=1d`
    const response = await fetch(url, {headers: {'User-Agent': USER_AGENT, Accept: 'application/json'}, timeout: REQUEST_TIMEOUT})
    let json = null
    try { json = await response.json() } catch(err) { json = null }
    const chart = json && json.chart
    if(!response.ok || !chart || chart.error) {
      throw new Error((chart && chart.error && chart.error.description) || `HTTP ${response.status}`)
    }
    const r = chart.result && chart.result[0]
    const m = r && r.meta
    if(!m || !Number.isFinite(m.regularMarketPrice) || String(m.symbol).toUpperCase() !== symbol) {
      throw new Error('unexpected response')
    }
    const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {}
    const bars = (r.timestamp || [])
      .map((t, i) => ({date: new Date(t*1000).toISOString(), close: q.close && q.close[i], open: q.open && q.open[i]}))
      .filter(b => Number.isFinite(b.close))
    const last = bars[bars.length - 1]
    const before = bars[bars.length - 2]
    return {
      quote: {
        name: m.longName || m.shortName || '',
        price: m.regularMarketPrice,
        dayOpen: last && Number.isFinite(last.open) ? last.open : null,
        dayHigh: m.regularMarketDayHigh,
        dayLow: m.regularMarketDayLow,
        prevClose: before ? before.close : m.chartPreviousClose,
        volume: m.regularMarketVolume,
        lastTrade: Number.isFinite(m.regularMarketTime) ? m.regularMarketTime*1000 : null,
      },
      daily: bars.map(b => ({date: b.date, close: b.close})).reverse(),
    }
  }

  async _stockDataQuotes(symbols) {
    const json = await this._request('quote', this._stockDataKey(), symbols.join(','))
    const bySymbol = {}
    for(const q of json.data) {
      if(q.ticker && Number.isFinite(q.price)) {
        bySymbol[q.ticker.toUpperCase()] = {
          name: q.name || '',
          price: q.price,
          dayOpen: q.day_open,
          dayHigh: q.day_high,
          dayLow: q.day_low,
          prevClose: q.previous_close_price,
          volume: q.volume,
          lastTrade: q.last_trade_time ? new Date(q.last_trade_time + 'Z').getTime() : null,
        }
      }
    }
    return bySymbol
  }

  _stockDataKey() {
    try {
      return this.config.getProp('stockdata.apiKey')
    } catch(err) {
      return null
    }
  }

  // A failed refresh keeps showing the last good data and retries on the next
  // cycle; the widget only shows an error when there is nothing to show.
  _handleError(what, err, cached) {
    const message = this._redact(err)
    if(cached) {
      this.logger.warn(`Stock ${what} refresh failed, keeping cached data: ${message}`)
    } else {
      this.logger.error(`Stock ${what} refresh failed: ${message}`)
      this.emit({error: message})
    }
  }

  // error messages can contain the request URL, which includes the API key
  _redact(err) {
    let message = String(err && err.message || err)
    const apiKey = this._stockDataKey()
    if(apiKey) message = message.split(apiKey).join('***')
    return message
  }

  async _request(endpoint, apiKey, symbols) {
    const url = `https://api.stockdata.org/v1/data/${endpoint}?symbols=${encodeURIComponent(symbols)}&api_token=${apiKey}`
    this.logger.log(`call https://api.stockdata.org/v1/data/${endpoint}?symbols=${symbols}&api_token=${apiKey.substr(0, 2)}...`)
    const response = await fetch(url)
    this.logger.debug(`${endpoint} Response received`, {ok: response.ok})
    const body = await response.text()
    let json
    try {
      json = JSON.parse(body)
    } catch(err) {
      // e.g. an HTML error page while StockData has an outage
      throw new Error(`StockData ${endpoint} returned HTTP ${response.status} without JSON`)
    }
    if(json.Note) throw new Error(json.Note)
    if(!json || !Array.isArray(json.data) || !json.data.length) {
      throw new Error(json.error?.message || `No stock data returned for ${symbols}`)
    }
    return json
  }

}

module.exports = StocksService
