// prisma/seed.js
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

async function main() {
  console.log('🌱 Spouštím seed...')

  // Subscription plány
  const plans = [
    { name: 'Měsíc', duration: 30, price: 19900 },   // 199.00 Kč
    { name: '3 měsíce', duration: 90, price: 49900 }, // 499.00 Kč
    { name: 'Rok', duration: 365, price: 149900 }     // 1499.00 Kč
  ]

  for (const plan of plans) {
    await prisma.subscriptionPlan.upsert({
      where: { name: plan.name },
      update: {},
      create: plan
    })
  }

  // Promo kód
  await prisma.promoCode.upsert({
    where: { code: 'TEST50' },
    update: {},
    create: {
      code: 'TEST50',
      discount: 100, // 100 % = zdarma
      maxUses: 50,
      usedCount: 0
    }
  })

  console.log('✅ Seed hotový!')
}

main()
  .then(async () => {
    await prisma.$disconnect()
  })
  .catch(async (e) => {
    console.error(e)
    await prisma.$disconnect()
    process.exit(1)
  })
