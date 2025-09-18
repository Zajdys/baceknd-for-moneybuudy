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
const { PrismaClient } = require('@prisma/client')
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY)
const OpenAI = require('openai')

const prisma = new PrismaClient()
const app = express()
const upload = multer({ dest: 'uploads/' })
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// Middleware
app.use(helmet())
app.use(cors())
app.use(morgan('dev'))
app.use(express.json())

// Helpers
function generateToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, process.env.JWT_SECRET, {
    expiresIn: '7d',
  })
}

function authMiddleware(req, res, next) {
  const header = req.headers['authorization']
  if (!header) return res.status(401).json({ error: 'Missing token' })

  const token = header.split(' ')[1]
  jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
    if (err) return res.status(401).json({ error: 'Invalid token' })
    req.user = decoded
    next()
  })
}

// ========== USER ==========

// Registrace
app.post('/register', async (req, res) => {
  const { email, password, name, phone } = req.body
  const hashed = await bcrypt.hash(password, 10)
  try {
    const user = await prisma.user.create({
      data: { email, password: hashed, name, phone },
    })
    res.json({ message: '✅ Registrace proběhla úspěšně', user })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// Login
app.post('/login', async (req, res) => {
  const { email, password } = req.body
  const user = await prisma.user.findUnique({ where: { email } })
  if (!user) return res.status(400).json({ error: 'User not found' })

  const valid = await bcrypt.compare(password, user.password)
  if (!valid) return res.status(400).json({ error: 'Invalid password' })

  const token = generateToken(user)
  res.json({ message: '✅ Přihlášení proběhlo úspěšně', token })
})

// Get profile
app.get('/me', authMiddleware, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, email: true, name: true, phone: true, subscription: true },
  })
  res.json({ message: `👋 Vítej, ${user.email}`, user })
})

// Update profile
app.put('/update-profile', authMiddleware, async (req, res) => {
  const { name, phone, subscription } = req.body
  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { name, phone, subscription },
  })
  res.json({ message: '✅ Profil byl úspěšně aktualizován', user })
})

// Delete account
app.delete('/delete-account', authMiddleware, async (req, res) => {
  await prisma.user.delete({ where: { id: req.user.id } })
  res.json({ message: '✅ Účet byl smazán' })
})

// ========== STRIPE ==========

app.post('/create-checkout-session', authMiddleware, async (req, res) => {
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [
        {
          price: process.env.STRIPE_PRICE_ID, // nastavíš ve Stripe Dashboard
          quantity: 1,
        },
      ],
      success_url: 'http://localhost:3000/success',
      cancel_url: 'http://localhost:3000/cancel',
      customer_email: req.user.email,
    })
    res.json({ url: session.url })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = req.headers['stripe-signature']
  let event

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (err) {
    return res.status(400).send(`Webhook error: ${err.message}`)
  }

  if (event.type === 'checkout.session.completed') {
    console.log('✅ Payment success:', event.data.object)
  }

  res.json({ received: true })
})

// ========== BROKER CSV/XLSX ==========

app.post('/portfolio', authMiddleware, upload.single('file'), async (req, res) => {
  const filePath = req.file.path
  const wb = xlsx.readFile(filePath)
  const sheet = wb.SheetNames[0]
  const data = xlsx.utils.sheet_to_json(wb.Sheets[sheet])

  const portfolio = await prisma.portfolio.create({
    data: {
      broker: 'Generic',
      userId: req.user.id,
      trades: {
        create: data.map((row) => ({
          type: row.type || 'buy',
          symbol: row.symbol,
          exchange: row.exchange || '',
          amount: parseFloat(row.amount || 0),
          unitPrice: parseFloat(row.unitPrice || 0),
          currency: row.currency || 'USD',
          fees: parseFloat(row.fees || 0),
          note: row.note || '',
          date: new Date(row.date),
        })),
      },
    },
  })

  res.json({ message: '✅ Portfolio uloženo', portfolio })
  fs.unlinkSync(filePath)
})

// ========== BANK CSV/PDF ==========

app.post('/upload-bank', authMiddleware, upload.single('file'), async (req, res) => {
  const filePath = req.file.path
  let transactions = []

  if (req.file.originalname.endsWith('.pdf')) {
    const dataBuffer = fs.readFileSync(filePath)
    const pdfData = await pdfParse(dataBuffer)
    const text = pdfData.text

    const ai = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Extract bank transactions from text.' },
        { role: 'user', content: text },
      ],
    })

    transactions = JSON.parse(ai.choices[0].message.content)
  } else {
    const wb = xlsx.readFile(filePath)
    const sheet = wb.SheetNames[0]
    transactions = xlsx.utils.sheet_to_json(wb.Sheets[sheet])
  }

  await prisma.bankTransaction.createMany({
    data: transactions.map((t) => ({
      date: new Date(t.date),
      amount: parseFloat(t.amount),
      currency: t.currency || 'CZK',
      category: t.category || 'Uncategorized',
      note: t.note || '',
      rawText: JSON.stringify(t),
      userId: req.user.id,
    })),
  })

  res.json({ message: '✅ Bankovní transakce uloženy', count: transactions.length })
  fs.unlinkSync(filePath)
})

// ========== RECEIPTS OCR/AI ==========

app.post('/upload-receipt', authMiddleware, upload.single('file'), async (req, res) => {
  const filePath = req.file.path
  const text = fs.readFileSync(filePath, 'utf8')

  const ai = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'Extract receipt items and categorize them.' },
      { role: 'user', content: text },
    ],
  })

  const items = JSON.parse(ai.choices[0].message.content)

  const receipt = await prisma.receipt.create({
    data: {
      rawText: text,
      items,
      userId: req.user.id,
    },
  })

  res.json({ message: '✅ Účtenka uložena', receipt })
  fs.unlinkSync(filePath)
})

// ========== START SERVER ==========

const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`✅ Backend běží na http://localhost:${PORT}`)
})
