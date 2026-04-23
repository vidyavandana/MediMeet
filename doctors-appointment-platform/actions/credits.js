"use server";

import { db } from "@/lib/prisma";
import { auth } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import { format } from "date-fns";

// Define credit allocations per plan
const PLAN_CREDITS = {
  free_user: 2,
  standard: 10,
  premium: 24,
};

// Each appointment costs 2 credits
const APPOINTMENT_CREDIT_COST = 2;

/**
 * Checks user's subscription and allocates monthly credits if needed
 */
export async function checkAndAllocateCredits(user) {
  try {
    if (!user) return null;

    // Only allocate credits for patients
    if (user.role !== "PATIENT") return user;

    // ✅ Fetch user with correct relation name
    const dbUser = await db.user.findUnique({
      where: { id: user.id },
      include: {
        credittransaction: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    if (!dbUser) return user;

    // Check subscription
    const { has } = await auth();

    const hasBasic = has({ plan: "free_user" });
    const hasStandard = has({ plan: "standard" });
    const hasPremium = has({ plan: "premium" });

    let currentPlan = null;
    let creditsToAllocate = 0;

    if (hasPremium) {
      currentPlan = "premium";
      creditsToAllocate = PLAN_CREDITS.premium;
    } else if (hasStandard) {
      currentPlan = "standard";
      creditsToAllocate = PLAN_CREDITS.standard;
    } else if (hasBasic) {
      currentPlan = "free_user";
      creditsToAllocate = PLAN_CREDITS.free_user;
    }

    if (!currentPlan) return dbUser;

    const currentMonth = format(new Date(), "yyyy-MM");

    // ✅ Safe check for transactions
    if (dbUser.credittransaction?.length > 0) {
      const latestTransaction = dbUser.credittransaction[0];

      const transactionMonth = format(
        new Date(latestTransaction.createdAt),
        "yyyy-MM"
      );

      const transactionPlan = latestTransaction.packageId;

      if (
        transactionMonth === currentMonth &&
        transactionPlan === currentPlan
      ) {
        return dbUser;
      }
    }

    // Allocate credits
    const updatedUser = await db.$transaction(async (tx) => {
      await tx.credittransaction.create({
        data: {
          userId: dbUser.id,
          amount: creditsToAllocate,
          type: "CREDIT_PURCHASE",
          packageId: currentPlan,
        },
      });

      const updated = await tx.user.update({
        where: { id: dbUser.id },
        data: {
          credits: {
            increment: creditsToAllocate,
          },
        },
      });

      return updated;
    });

    revalidatePath("/doctors");
    revalidatePath("/appointments");

    return updatedUser;
  } catch (error) {
    console.error(
      "Failed to check subscription and allocate credits:",
      error?.message || error
    );
    return null;
  }
}

/**
 * Deducts credits for booking an appointment
 */
export async function deductCreditsForAppointment(userId, doctorId) {
  try {
    const user = await db.user.findUnique({
      where: { id: userId },
    });

    const doctor = await db.user.findUnique({
      where: { id: doctorId },
    });

    if (!user) throw new Error("User not found");

    if (user.credits < APPOINTMENT_CREDIT_COST) {
      throw new Error("Insufficient credits to book an appointment");
    }

    if (!doctor) {
      throw new Error("Doctor not found");
    }

    const result = await db.$transaction(async (tx) => {
      // ✅ FIXED: correct model name
      await tx.credittransaction.create({
        data: {
          userId: user.id,
          amount: -APPOINTMENT_CREDIT_COST,
          type: "APPOINTMENT_DEDUCTION",
        },
      });

      // ✅ FIXED: correct model name
      await tx.credittransaction.create({
        data: {
          userId: doctor.id,
          amount: APPOINTMENT_CREDIT_COST,
          type: "APPOINTMENT_DEDUCTION",
        },
      });

      const updatedUser = await tx.user.update({
        where: { id: user.id },
        data: {
          credits: {
            decrement: APPOINTMENT_CREDIT_COST,
          },
        },
      });

      await tx.user.update({
        where: { id: doctor.id },
        data: {
          credits: {
            increment: APPOINTMENT_CREDIT_COST,
          },
        },
      });

      return updatedUser;
    });

    return { success: true, user: result };
  } catch (error) {
    console.error("Failed to deduct credits:", error);
    return { success: false, error: error.message };
  }
}