package libgm

import (
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// fillMissingIDs restores top-level conversation and message IDs that the
// phone now sends only in nested fields.
func fillMissingIDs(msg proto.Message) {
	if msg != nil {
		fillMissingIDsReflect(msg.ProtoReflect())
	}
}

func fillMissingIDsReflect(m protoreflect.Message) {
	if !m.IsValid() {
		return
	}
	switch v := m.Interface().(type) {
	case *gmproto.Conversation:
		if v.ConversationID == "" {
			v.ConversationID = v.GetSomeKindOfGroupID().GetConversationID()
		}
	case *gmproto.TypingData:
		if v.ConversationID == "" {
			v.ConversationID = v.GetSomeKindOfGroupID().GetConversationID()
		}
	case *gmproto.Message:
		if v.MessageID == "" {
			v.MessageID = v.GetAnotherMessageID().GetMessageID()
		}
		if v.ConversationID == "" {
			v.ConversationID = v.GetSomeKindOfGroupID().GetConversationID()
		}
	}
	m.Range(func(fd protoreflect.FieldDescriptor, val protoreflect.Value) bool {
		if fd.Message() == nil || fd.IsMap() {
			return true
		}
		if fd.IsList() {
			list := val.List()
			for i := 0; i < list.Len(); i++ {
				fillMissingIDsReflect(list.Get(i).Message())
			}
		} else {
			fillMissingIDsReflect(val.Message())
		}
		return true
	})
}
