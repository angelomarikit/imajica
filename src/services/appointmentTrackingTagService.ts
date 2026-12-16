import { isSupabaseConfigured, supabase } from '@/lib/supabase'
import { isClientTrackingTag, type ClientTrackingTag } from '@/constants/clientTrackingTag'

export async function setAppointmentClientTrackingTag(input: {
  appointmentId: string
  tag: ClientTrackingTag
}): Promise<void> {
  if (!isSupabaseConfigured || !supabase) {
    throw new Error('Supabase not configured')
  }
  if (!isClientTrackingTag(input.tag)) {
    throw new Error('Invalid client tracking tag')
  }
  const { error } = await supabase.rpc('set_appointment_client_tracking_tag', {
    p_appointment_id: input.appointmentId,
    p_tag: input.tag,
  })
  if (error) throw new Error(error.message)
}