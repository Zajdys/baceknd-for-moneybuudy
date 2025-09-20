// server.js
require('dotenv').config()
const express = require('express')
const cors = require('cors')
const helmet = require('helmet')
const morgan = require('morgan')
const multer = require('multer')
const bcrypt = require('bcrypt')
const jwt = require('jsonwebtoken')
const fs = require('fs')
const pdfParse = require('pdf-parse')
const xlsx = require('xlsx')
const yahooFinance = require('yahoo-finance2').default
const { PrismaClient } = require('@prisma/client')
const Stripe = require('stripe')
const OpenAI = require('openai')

// inicializace
const app = express()
const prisma = new PrismaClient()
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
const upload = multer({ dest: 'uploads/' })

// middleware
app.use(helmet())
app.use(cors())
app.use(morgan('dev'))
app.use(express.json())

// healthcheck endpoint
app.get('/health', (req, res) => {
  res.status(200).send('OK')
})

// registrace
app.post('/register', async (req, res) => {
  try {
    const { email, password, name, phone } = req.body
    const hashed = await bcrypt.hash(password, 10)
    const user = await prisma.user.create({
      data: { email, password: hashed, name, phone, subscription: null }
    })
    res.json({ message: '✅ Registrace proběhla úspěšně', user })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// login
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body
    const user = await prisma.user.findUnique({ where: { email } })
    if (!user) return res.status(401).json({ error: '❌ Uživatelský účet nenalezen' })
    const valid = await bcrypt.compare(password, user.password)
    if (!valid) return res.status(401).json({ error: '❌ Špatné heslo' })

    const token = jwt.sign(
      { id: user.id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    )
    res.json({ message: '✅ Přihlášení proběhlo úspěšně', token })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// update profilu
app.put('/update-profile', async (req, res) => {
  try {
    const { email, name, phone, subscription } = req.body
    const updated = await prisma.user.update({
      where: { email },
      data: { name, phone, subscription, updatedAt: new Date() }
    })
    res.json({ message: '✅ Profil byl úspěšně aktualizován', user: updated })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// smazání účtu
app.delete('/delete-account', async (req, res) => {
  try {
    const { email } = req.body
    await prisma.user.delete({ where: { email } })
    res.json({ message: '✅ Účet byl úspěšně smazán' })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Stripe: vytvoření subscription
app.post('/create-subscription', async (req, res) => {
  try {
    const { priceId } = req.body
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: 'https://tvoje-aplikace.cz/success',
      cancel_url: 'https://tvoje-aplikace.cz/cancel'
    })
    res.json({ url: session.url })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// Stripe webhook
app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['stripe-signature']
  let event
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`)
  }

  if (event.type === 'customer.subscription.updated') {
    console.log('🔄 Subscription updated:', event.data.object.id)
  }
  if (event.type === 'customer.subscription.deleted') {
    console.log('❌ Subscription canceled:', event.data.object.id)
  }
  res.json({ received: true })
})

// upload portfolia (CSV/XLSX)
app.post('/portfolio', upload.single('file'), async (req, res) => {
  try {
    const filePath = req.file.path
    const wb = xlsx.readFile(filePath)
    const sheet = wb.Sheets[wb.SheetNames[0]]
    const rows = xlsx.utils.sheet_to_json(sheet)

    // jednoduchý výpočet portfolia
    let portfolio = {}
    for (const row of rows) {
      const { symbol, amount, unitPrice } = row
      if (!portfolio[symbol]) {
        portfolio[symbol] = { totalAmount: 0, totalInvested: 0 }
      }
      portfolio[symbol].totalAmount += Number(amount)
      portfolio[symbol].totalInvested += Number(amount) * Number(unitPrice)
    }

    // přidání live ceny z Yahoo Finance
    for (const symbol of Object.keys(portfolio)) {
      try {
        const q = await yahooFinance.quote(symbol)
        portfolio[symbol].currentPrice = q.regularMarketPrice
      } catch (e) {
        portfolio[symbol].currentPrice = null
      }
    }

    res.json({ brokerFile: req.file.originalname, totalRows: rows.length, portfolio })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// bank statement upload (CSV nebo PDF)
app.post('/bank-statement', upload.single('file'), async (req, res) => {
  try {
    const filePath = req.file.path
    let text = ''

    if (req.file.mimetype === 'application/pdf') {
      const data = await pdfParse(fs.readFileSync(filePath))
      text = data.text
    } else {
      const wb = xlsx.readFile(filePath)
      const sheet = wb.Sheets[wb.SheetNames[0]]
      text = JSON.stringify(xlsx.utils.sheet_to_json(sheet))
    }

    // pošli do OpenAI na rozpoznání kategorií
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'Rozděl transakce do kategorií jako Potraviny, Doprava, Bydlení, Elektronika, Ostatní.'
        },
        { role: 'user', content: text }
      ]
    })

    res.json({ categorized: completion.choices[0].message.content })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// start serveru
const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`✅ Backend běží na http://localhost:${PORT}`)
})
