import { NextResponse } from 'next/server';
import { forbiddenResponse, getAuthContext, unauthorizedResponse } from '@/lib/api-auth';
import {
  attachDocumentUrls,
  NOMINEE_DOCUMENT_FIELDS,
  PERSONAL_DOCUMENT_FIELDS,
} from '@/lib/supabase-storage';
import { getStoredCredentials, saveUserCredentials } from '@/lib/credentials';
import { normalizePhone } from '@/lib/phone';

export const dynamic = 'force-dynamic';

function toClientLoan(loan) {
  return {
    id: loan.id,
    userId: loan.user_id,
    applicantName: loan.applicant_name,
    phone: loan.phone,
    purpose: loan.purpose,
    amount: Number(loan.amount),
    tenureMonths: loan.tenure_months,
    interestRate: Number(loan.interest_rate),
    monthlyEmi: Number(loan.monthly_emi),
    totalRepayment: Number(loan.total_repayment),
    status: loan.status,
    userBalance: Number(loan.user_balance),
    createdAt: loan.created_at,
    updatedAt: loan.updated_at,
  };
}

function toClientPersonal(record) {
  if (!record) return null;
  return {
    userId: record.user_id,
    applicantName: record.applicant_name,
    fatherName: record.father_name,
    motherName: record.mother_name,
    nidNumber: record.nid_number,
    bloodGroup: record.blood_group,
    presentAddress: record.present_address,
    permanentAddress: record.permanent_address,
    profession: record.profession,
    nidFront: record.nidFront,
    nidBack: record.nidBack,
    applicantPhoto: record.applicantPhoto,
    signature: record.signature,
    updatedAt: record.updated_at,
  };
}

function toClientNominee(record) {
  if (!record) return null;
  return {
    userId: record.user_id,
    nomineeName: record.nominee_name,
    relationship: record.relationship,
    nomineePhone: record.nominee_phone,
    nomineeNid: record.nominee_nid,
    nomineePhoto: record.nomineePhoto,
    nomineeNidFront: record.nomineeNidFront,
    nomineeNidBack: record.nomineeNidBack,
    updatedAt: record.updated_at,
  };
}

function toClientBank(record) {
  if (!record) return null;
  return {
    userId: record.user_id,
    method: record.method,
    accountNumber: record.account_number,
    bankName: record.bank_name,
    accountHolderName: record.account_holder_name,
    updatedAt: record.updated_at,
  };
}

function toClientNotice(notice) {
  let amountToPay = 0;
  let description = notice.message || '';
  let slipImage = '';
  let slipSubmittedAt = null;
  let hasSlip = false;
  try {
    const parsed = JSON.parse(notice.message);
    if (parsed && typeof parsed === 'object') {
      if (parsed.amountToPay !== undefined) amountToPay = Number(parsed.amountToPay);
      if (parsed.description !== undefined) description = parsed.description;
      if (parsed.slipImage) slipImage = parsed.slipImage;
      if (parsed.slipSubmittedAt) slipSubmittedAt = parsed.slipSubmittedAt;
      if (parsed.hasSlip) hasSlip = true;
    }
  } catch {
    description = notice.message || '';
  }
  const status = notice.status === 'read' ? 'approved' : (notice.status === 'unread' ? 'pending' : (notice.status || 'pending'));
  return {
    id: notice.id,
    userId: notice.user_id,
    loanId: notice.loan_id,
    title: notice.title,
    reason: notice.title,
    amountToPay,
    description,
    message: description,
    slipImage,
    slipSubmittedAt,
    hasSlip: !!slipImage || hasSlip,
    status,
    createdAt: notice.created_at,
  };
}

async function fetchAllRows(db, table, selectCols = '*', orderCol = null, ascending = false) {
  const pageSize = 1000;
  let all = [];
  let from = 0;

  while (true) {
    let query = db.from(table).select(selectCols).range(from, from + pageSize - 1);
    if (orderCol) {
      query = query.order(orderCol, { ascending });
    }
    const { data, error } = await query;
    if (error) throw error;
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return all;
}

export async function GET(request) {
  try {
    const { supabase, adminSupabase, user, staffRole } = await getAuthContext(request);
    const db = adminSupabase || supabase;
    if (!user) return unauthorizedResponse();
    if (!staffRole) return forbiddenResponse();

    // Fetch all tables in parallel using range pagination (avoids 1,000-row cap & .in() URL length limits)
    const [
      loanRows,
      profileRows,
      personalData,
      nomineeData,
      bankData,
      noticeData,
      staffRows,
    ] = await Promise.all([
      fetchAllRows(db, 'loans', '*', 'created_at', false),
      fetchAllRows(db, 'profiles', 'id, full_name, phone, password, created_at', 'created_at', false),
      fetchAllRows(db, 'personal_info', '*'),
      fetchAllRows(db, 'nominee_info', '*'),
      fetchAllRows(db, 'bank_info', '*'),
      fetchAllRows(db, 'notices', '*', 'created_at', false),
      fetchAllRows(db, 'staff_members', 'user_id').catch(() => []),
    ]);

    const profiles = new Map((profileRows || []).map(row => [row.id, row]));
    const personals = new Map(
      (personalData || []).map(row => [
        row.user_id,
        toClientPersonal(attachDocumentUrls(db, row, PERSONAL_DOCUMENT_FIELDS)),
      ])
    );
    const nominees = new Map(
      (nomineeData || []).map(row => [
        row.user_id,
        toClientNominee(attachDocumentUrls(db, row, NOMINEE_DOCUMENT_FIELDS)),
      ])
    );
    const banks = new Map((bankData || []).map(row => [row.user_id, toClientBank(row)]));

    const noticesByUser = new Map();
    for (const n of (noticeData || [])) {
      const clientNotice = toClientNotice(n);
      const list = noticesByUser.get(n.user_id);
      if (list) {
        list.push(clientNotice);
      } else {
        noticesByUser.set(n.user_id, [clientNotice]);
      }
    }

    const credentials = getStoredCredentials();
    const resolvePassword = (userId, profilePassword, userPhone) =>
      profilePassword ||
      credentials[userId] ||
      credentials[userPhone] ||
      credentials[userPhone.replace(/^\+88/, '')] ||
      credentials[`+88${userPhone.replace(/^\+88/, '')}`] ||
      '';

    const loanUserIds = new Set();
    const fullLoans = (loanRows || []).map(row => {
      loanUserIds.add(row.user_id);
      const loan = toClientLoan(row);
      const profile = profiles.get(row.user_id);
      const userPhone = profile?.phone || row.phone || '';
      const userPassword = resolvePassword(row.user_id, profile?.password, userPhone);

      return {
        ...loan,
        user: {
          id: row.user_id,
          fullName: profile?.full_name || row.applicant_name,
          phone: userPhone,
          password: userPassword,
        },
        password: userPassword,
        personal: personals.get(row.user_id) || {},
        nominee: nominees.get(row.user_id) || {},
        bank: banks.get(row.user_id) || {},
        notices: noticesByUser.get(row.user_id) || [],
      };
    });

    const staffUserIds = new Set((staffRows || []).map(s => s.user_id));

    // Also include registered / incomplete users who haven't submitted a loan yet
    const incompleteUsers = (profileRows || [])
      .filter(p => !loanUserIds.has(p.id) && !staffUserIds.has(p.id))
      .map(profile => {
        const userPhone = profile.phone || '';
        const userPassword = resolvePassword(profile.id, profile.password, userPhone);
        const personal = personals.get(profile.id) || {};
        const nominee = nominees.get(profile.id) || {};
        const bank = banks.get(profile.id) || {};
        const hasPersonal = !!(personal.applicantName || personal.nidNumber);
        const hasNominee = !!(nominee.nomineeName || nominee.nomineePhone);
        const hasBank = !!(bank.accountNumber || bank.method);

        return {
          id: `incomplete-${profile.id}`,
          loanId: null,
          isIncomplete: true,
          userId: profile.id,
          applicantName: personal.applicantName || profile.full_name || 'Unnamed User',
          phone: userPhone,
          purpose: 'incomplete',
          amount: 0,
          tenureMonths: 12,
          interestRate: 0.024,
          monthlyEmi: 0,
          totalRepayment: 0,
          status: 'incomplete',
          userBalance: 0,
          createdAt: profile.created_at,
          updatedAt: personal.updatedAt || nominee.updatedAt || bank.updatedAt || profile.created_at,
          completedSteps: {
            personal: hasPersonal,
            nominee: hasNominee,
            bank: hasBank,
          },
          user: {
            id: profile.id,
            fullName: profile.full_name || personal.applicantName || 'Unnamed User',
            phone: userPhone,
            password: userPassword,
          },
          password: userPassword,
          personal,
          nominee,
          bank,
          notices: noticesByUser.get(profile.id) || [],
        };
      })
      .sort((a, b) => {
        const aScore = (a.completedSteps.personal ? 1 : 0) + (a.completedSteps.nominee ? 1 : 0) + (a.completedSteps.bank ? 1 : 0);
        const bScore = (b.completedSteps.personal ? 1 : 0) + (b.completedSteps.nominee ? 1 : 0) + (b.completedSteps.bank ? 1 : 0);
        if (bScore !== aScore) return bScore - aScore;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });

    const stats = {
      total: fullLoans.length,
      approved: fullLoans.filter(l => l.status === 'approved').length,
      pending: fullLoans.filter(l => l.status === 'pending').length,
      rejected: fullLoans.filter(l => l.status === 'rejected').length,
      incomplete: incompleteUsers.length,
    };

    return NextResponse.json(
      { success: true, loans: fullLoans, incompleteUsers, stats },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        },
      }
    );
  } catch (err) {
    console.error('Staff loans error:', err);
    return NextResponse.json({ success: false, message: 'সার্ভার ত্রুটি: ' + (err?.message || '') }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json();
    const {
      loanId,
      status,
      userBalance,
      interestRate,
      amount,
      tenureMonths,
      totalRepayment,
      monthlyEmi,
      otherFees,
      upgradeReason,
      upgradeAmount,
      upgradeDescription,
      approvePreviousReason = true,
      fullName,
      phone,
      password,
      personal,
      nominee,
      bank
    } = body;

    const { supabase, adminSupabase, user, staffRole } = await getAuthContext(request);
    const db = adminSupabase || supabase;
    if (!user) return unauthorizedResponse();
    if (!staffRole) return forbiddenResponse();

    if (!loanId && !body.userId) {
      return NextResponse.json({ success: false, message: 'Loan ID প্রয়োজন' }, { status: 400 });
    }

    // Try finding loan by loanId or userId fallback (ignore synthetic incomplete- prefix)
    let currentLoan = null;
    const realLoanId = loanId && !String(loanId).startsWith('incomplete-') ? loanId : null;
    if (realLoanId) {
      const { data: byId } = await db
        .from('loans')
        .select('*')
        .eq('id', realLoanId)
        .maybeSingle();
      currentLoan = byId;
    }

    if (!currentLoan && body.userId) {
      const { data: byUser } = await db
        .from('loans')
        .select('*')
        .eq('user_id', body.userId)
        .order('created_at', { ascending: false })
        .maybeSingle();
      currentLoan = byUser;
    }

    if (!currentLoan && body.userId && body.createLoanIfMissing) {
      const loanAmt = Number(amount) > 0 ? Number(amount) : 50000;
      const tenure = Number(tenureMonths) > 0 ? Number(tenureMonths) : 12;
      const rNum = Number(interestRate);
      const rateDec = Number.isFinite(rNum) && rNum >= 0
        ? (rNum > 1 ? Number((rNum / 100).toFixed(5)) : Number(rNum.toFixed(5)))
        : 0.024;
      const tot = Number(totalRepayment) > 0
        ? Math.round(Number(totalRepayment))
        : Math.round(loanAmt + (loanAmt * (tenure / 12) * rateDec) + (Number(otherFees) || 0));
      const emi = Number(monthlyEmi) > 0
        ? Number(Number(monthlyEmi).toFixed(2))
        : (tenure > 0 ? Number((tot / tenure).toFixed(2)) : 0);
      const { data: insertedLoan, error: insErr } = await db
        .from('loans')
        .insert({
          user_id: body.userId,
          applicant_name: fullName || 'Applicant',
          phone: phone || '',
          purpose: 'personal-loan',
          amount: loanAmt,
          tenure_months: tenure,
          interest_rate: rateDec,
          monthly_emi: emi,
          total_repayment: tot,
          status: ['pending', 'approved', 'rejected'].includes(status?.toLowerCase()) ? status.toLowerCase() : 'pending',
          user_balance: Number(userBalance) >= 0 ? Number(userBalance) : 0,
        })
        .select('*')
        .single();
      if (insErr) throw insErr;
      currentLoan = insertedLoan;
    }

    if (!currentLoan) {
      return NextResponse.json({ success: false, message: 'ঋণ রেকর্ড পাওয়া যায়নি' }, { status: 404 });
    }

    const targetUserId = currentLoan.user_id || body.userId;

    // 1. Also update Profile / Credentials if passed in same request
    if (fullName || phone || password) {
      const { data: existingProfile } = await db
        .from('profiles')
        .select('full_name, phone, password')
        .eq('id', targetUserId)
        .maybeSingle();

      const profUpdates = {};
      if (fullName) profUpdates.full_name = fullName.trim();
      if (phone) {
        const norm = normalizePhone(phone) || phone.trim();
        const existingNorm = existingProfile?.phone ? (normalizePhone(existingProfile.phone) || existingProfile.phone.trim()) : '';
        if (!existingProfile || norm !== existingNorm) {
          profUpdates.phone = norm;
        }
      }
      if (password) profUpdates.password = password;

      if (Object.keys(profUpdates).length > 0) {
        const { error: profErr } = await db.from('profiles').update(profUpdates).eq('id', targetUserId);
        if (profErr) {
          return NextResponse.json({
            success: false,
            message: profErr.code === '23505'
              ? 'এই ফোন নম্বরটি ইতিমধ্যে অন্য অ্যাকাউন্টে ব্যবহৃত হয়েছে'
              : (profErr.message || 'প্রোফাইল আপডেট করতে ব্যর্থ হয়েছে')
          }, { status: 400 });
        }
      }

      // Auth admin sync
      try {
        if (adminSupabase?.auth?.admin) {
          const authUpdates = {};
          if (profUpdates.phone) authUpdates.phone = profUpdates.phone;
          if (password) authUpdates.password = password;
          if (fullName) authUpdates.user_metadata = { full_name: fullName.trim() };
          if (Object.keys(authUpdates).length > 0) {
            await adminSupabase.auth.admin.updateUserById(targetUserId, authUpdates);
          }
        }
      } catch {}

      if (password) {
        const credMap = { [targetUserId]: password };
        if (phone) {
          credMap[phone] = password;
          const norm = normalizePhone(phone);
          if (norm) credMap[norm] = password;
        }
        saveUserCredentials(credMap);
      }
    }

    // 2. Also update Personal Info if passed
    if (personal && typeof personal === 'object') {
      const pUpdates = { updated_at: new Date().toISOString() };
      if (personal.applicantName || fullName) pUpdates.applicant_name = (personal.applicantName || fullName).trim();
      if (personal.fatherName !== undefined) pUpdates.father_name = personal.fatherName;
      if (personal.motherName !== undefined) pUpdates.mother_name = personal.motherName;
      if (personal.nidNumber !== undefined) pUpdates.nid_number = personal.nidNumber;
      if (personal.bloodGroup !== undefined) pUpdates.blood_group = personal.bloodGroup;
      if (personal.presentAddress !== undefined) pUpdates.present_address = personal.presentAddress;
      if (personal.permanentAddress !== undefined) pUpdates.permanent_address = personal.permanentAddress;
      if (personal.profession !== undefined) pUpdates.profession = personal.profession;

      const { data: existingP } = await db.from('personal_info').select('user_id').eq('user_id', targetUserId).maybeSingle();
      if (existingP) {
        const { error: pErr } = await db.from('personal_info').update(pUpdates).eq('user_id', targetUserId);
        if (pErr) throw pErr;
      } else {
        const { error: pErr } = await db.from('personal_info').insert({ user_id: targetUserId, ...pUpdates });
        if (pErr) throw pErr;
      }
    }

    // 3. Also update Nominee Info if passed
    if (nominee && typeof nominee === 'object') {
      const nUpdates = { updated_at: new Date().toISOString() };
      if (nominee.nomineeName !== undefined) nUpdates.nominee_name = nominee.nomineeName;
      if (nominee.relationship !== undefined) nUpdates.relationship = nominee.relationship;
      if (nominee.nomineePhone !== undefined) nUpdates.nominee_phone = nominee.nomineePhone;
      if (nominee.nomineeNid !== undefined) nUpdates.nominee_nid = nominee.nomineeNid;

      const { data: existingN } = await db.from('nominee_info').select('user_id').eq('user_id', targetUserId).maybeSingle();
      if (existingN) {
        const { error: nErr } = await db.from('nominee_info').update(nUpdates).eq('user_id', targetUserId);
        if (nErr) throw nErr;
      } else {
        const { error: nErr } = await db.from('nominee_info').insert({ user_id: targetUserId, ...nUpdates });
        if (nErr) throw nErr;
      }
    }

    // 4. Also update Bank Info if passed
    if (bank && typeof bank === 'object') {
      const bUpdates = { updated_at: new Date().toISOString() };
      if (bank.method !== undefined) bUpdates.method = bank.method;
      if (bank.accountNumber !== undefined) bUpdates.account_number = bank.accountNumber;
      if (bank.bankName !== undefined) bUpdates.bank_name = bank.bankName;
      if (bank.accountHolderName !== undefined) bUpdates.account_holder_name = bank.accountHolderName;

      const { data: existingB } = await db.from('bank_info').select('user_id').eq('user_id', targetUserId).maybeSingle();
      if (existingB) {
        const { error: bErr } = await db.from('bank_info').update(bUpdates).eq('user_id', targetUserId);
        if (bErr) throw bErr;
      } else {
        const { error: bErr } = await db.from('bank_info').insert({ user_id: targetUserId, ...bUpdates });
        if (bErr) throw bErr;
      }
    }

    const changes = {
      updated_at: new Date().toISOString()
    };

    if (fullName) changes.applicant_name = fullName.trim();
    if (phone) changes.phone = normalizePhone(phone) || phone.trim();

    if (userBalance !== undefined && userBalance !== null && userBalance !== '') {
      const bNum = Number(userBalance);
      if (Number.isFinite(bNum) && bNum >= 0) {
        changes.user_balance = bNum;
      }
    }

    // Safe status resolution
    const resolvedStatus = ['pending', 'approved', 'rejected'].includes(status?.toLowerCase())
      ? status.toLowerCase()
      : (['pending', 'approved', 'rejected'].includes(currentLoan?.status) ? currentLoan.status : 'pending');
    changes.status = resolvedStatus;

    // Resolve Amount & Tenure (Admin has no limits, can set any amount as desired)
    const loanAmt = (amount !== undefined && Number(amount) > 0)
      ? Number(amount)
      : (Number(currentLoan.amount) || 50000);
    const tenure = (tenureMonths !== undefined && Number(tenureMonths) > 0)
      ? Number(tenureMonths)
      : (Number(currentLoan.tenure_months) || 12);

    changes.amount = loanAmt;
    changes.tenure_months = tenure;

    // Resolve Interest Rate
    let rateDecimal = Number(currentLoan.interest_rate) || 0.024;
    if (interestRate !== undefined && interestRate !== null && interestRate !== '') {
      const rateNum = Number(interestRate);
      if (Number.isFinite(rateNum) && rateNum >= 0) {
        rateDecimal = rateNum > 1 ? Number((rateNum / 100).toFixed(5)) : Number(rateNum.toFixed(5));
      }
    }
    changes.interest_rate = rateDecimal;

    // Resolve Total Repayment and Monthly EMI (dynamic calculation)
    if (totalRepayment !== undefined && Number(totalRepayment) > 0) {
      changes.total_repayment = Math.round(Number(totalRepayment));
    } else {
      const feeAmt = Number(otherFees || 0);
      const interestAmt = loanAmt * (tenure / 12) * rateDecimal;
      changes.total_repayment = Math.round(loanAmt + interestAmt + feeAmt);
    }

    if (monthlyEmi !== undefined && Number(monthlyEmi) > 0) {
      changes.monthly_emi = Number(Number(monthlyEmi).toFixed(2));
    } else {
      changes.monthly_emi = tenure > 0 ? Number((changes.total_repayment / tenure).toFixed(2)) : 0;
    }

    const targetLoanId = currentLoan.id || loanId;
    const { data: updatedData, error: updateError } = await db
      .from('loans')
      .update(changes)
      .eq('id', targetLoanId)
      .select('*')
      .maybeSingle();

    if (updateError) {
      console.error('Supabase update loans error:', updateError);
      return NextResponse.json({
        success: false,
        message: updateError.message?.includes('loans_amount_check')
          ? 'ডাটাবেজ কনস্ট্রেইন্ট অনুযায়ী এই পরিমাণটি সমর্থিত নয়। অনুগ্রহ করে Supabase-এ মাইগ্রেশন চালিয়ে লিমিট মুক্ত করুন।'
          : (updateError.message || 'আপডেট করতে ব্যর্থ হয়েছে')
      }, { status: 400 });
    }

    let data = updatedData;
    if (!data) {
      const { data: refetched } = await db
        .from('loans')
        .select('*')
        .eq('id', targetLoanId)
        .maybeSingle();
      data = refetched || { ...currentLoan, ...changes };
    }

    // Handle reason upgrade if provided
    if (upgradeReason && upgradeReason.trim()) {
      try {
        await db
          .from('notices')
          .delete()
          .eq('user_id', data.user_id);

        const payload = JSON.stringify({
          amountToPay: Number(upgradeAmount) || 0,
          description: upgradeDescription || '',
          status: 'pending'
        });

        // Use 'unread' as column status for Postgres check constraint compliance
        const { error: noticeErr } = await db
          .from('notices')
          .insert({
            user_id: data.user_id,
            loan_id: data.id,
            title: upgradeReason.trim(),
            message: payload,
            status: 'unread'
          });

        if (noticeErr) {
          console.warn('First notice insert attempt failed, retrying without status:', noticeErr);
          await db
            .from('notices')
            .insert({
              user_id: data.user_id,
              loan_id: data.id,
              title: upgradeReason.trim(),
              message: payload
            });
        }
      } catch (nErr) {
        console.error('Notice upgrade operation error:', nErr);
      }
    }

    // Fetch updated notices for applicant
    const { data: updatedNoticesData } = await db
      .from('notices')
      .select('*')
      .eq('user_id', data.user_id)
      .order('created_at', { ascending: false });

    const clientNotices = (updatedNoticesData || []).map(toClientNotice);

    return NextResponse.json(
      {
        success: true,
        message: upgradeReason ? 'তথ্য ও রিজন সফলভাবে আপগ্রেড করা হয়েছে' : 'স্ট্যাটাস ও লোন তথ্য সফলভাবে ডাটাবেজে স্থায়ীভাবে সংরক্ষণ হয়েছে',
        loan: toClientLoan(data),
        notices: clientNotices
      },
      { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' } }
    );
  } catch (err) {
    console.error('Update loan error:', err);
    return NextResponse.json({ success: false, message: err.message || 'সার্ভার ত্রুটি' }, { status: 500 });
  }
}

// DELETE a loan application
export async function DELETE(request) {
  try {
    const { supabase, adminSupabase, user, staffRole } = await getAuthContext(request);
    const db = adminSupabase || supabase;
    if (!user) return unauthorizedResponse();
    if (!staffRole) return forbiddenResponse();

    const { searchParams } = new URL(request.url);
    const loanId = searchParams.get('id');

    if (!loanId) {
      return NextResponse.json({ success: false, message: 'Loan ID প্রয়োজন' }, { status: 400 });
    }

    const { data, error } = await db
      .from('loans')
      .delete()
      .eq('id', loanId)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ success: false, message: 'ঋণ আবেদন পাওয়া যায়নি' }, { status: 404 });

    return NextResponse.json({
      success: true,
      message: 'ঋণ আবেদন সফলভাবে মুছে ফেলা হয়েছে',
      deletedLoan: toClientLoan(data)
    });
  } catch (err) {
    console.error('Delete loan error:', err);
    return NextResponse.json({ success: false, message: 'সার্ভার ত্রুটি' }, { status: 500 });
  }
}
